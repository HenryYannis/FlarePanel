// Cloudflare D1 / R2 / KV API 封装
import { t, langHeaders } from './i18n.js';

let credentials = { accountId: '', apiToken: '' };

export function setCredentials(accountId, apiToken) {
    credentials.accountId = accountId;
    credentials.apiToken = apiToken;
}

export function getCredentials() {
    return credentials;
}

// 发给 /api/cf 代理的公共请求头：登录 Token + 界面语言（代理按语言返回错误信息）
function authHeaders() {
    return {
        'Authorization': `Bearer ${credentials.apiToken}`,
        ...langHeaders()
    };
}

export async function cfRequest(path, method = 'GET', body = null) {
    // 代理请求以绕过 CORS 限制，路由到 Cloudflare Pages Functions
    const url = `/api/cf/accounts/${credentials.accountId}${path}`;
    const options = {
        method,
        headers: {
            ...authHeaders(),
            'Content-Type': 'application/json'
        }
    };
    if (body) options.body = JSON.stringify(body);

    try {
        const res = await fetch(url, options);
        const text = await res.text(); // 先读取为文本
        let data;
        try {
            data = JSON.parse(text);
        } catch (parseErr) {
            console.error("Failed to parse response, raw body:", text);
            throw new Error(t('api.invalidResponse'));
        }
        
        if (!res.ok || !data.success) {
            throw new Error(data.errors?.[0]?.message || data.error || t('api.requestFailed'));
        }
        return data;
    } catch (err) {
        console.error("API Error:", err);
        throw err;
    }
}

export async function fetchDatabases() {
    return await cfRequest('/d1/database');
}

export async function queryDatabase(dbId, sql, params = []) {
    return await cfRequest(`/d1/database/${dbId}/query`, 'POST', { sql, params });
}

// ============================================
// Cloudflare R2 对象存储 API 封装
// ============================================

function pickObjects(res) {
    if (Array.isArray(res?.result)) return res.result;
    if (Array.isArray(res?.result?.objects)) return res.result.objects;
    return [];
}

/**
 * 列出前缀下的对象（自动翻页，单页最多 1000 个）
 * delimiter 传 '/' 时只列当前一层：objects 为文件，prefixes 为子目录
 */
export async function listR2Objects(bucketName, prefix = '', { delimiter = '' } = {}) {
    const objects = [];
    const prefixes = new Set();
    let cursor = '';
    for (let page = 0; page < 100; page++) {
        const params = new URLSearchParams({ prefix, per_page: '1000' });
        if (delimiter) params.set('delimiter', delimiter);
        if (cursor) params.set('cursor', cursor);
        const res = await cfRequest(`/r2/buckets/${bucketName}/objects?${params.toString()}`);
        objects.push(...pickObjects(res));
        (res.result_info?.delimited || []).forEach(p => prefixes.add(p));
        cursor = res.result_info?.cursor || '';
        if (!res.result_info?.is_truncated || !cursor) break;
    }
    return { objects, prefixes: Array.from(prefixes) };
}

export async function fetchBuckets() {
    return await cfRequest('/r2/buckets');
}

export async function putR2Object(bucketName, key, arrayBuffer, contentType = 'application/octet-stream') {
    const url = `/api/cf/accounts/${credentials.accountId}/r2/buckets/${bucketName}/objects/${encodeURIComponent(key)}`;
    const options = {
        method: 'PUT',
        headers: {
            ...authHeaders(),
            'Content-Type': contentType
        },
        body: arrayBuffer
    };

    const res = await fetch(url, options);
    if (!res.ok) {
        const text = await res.text();
        throw new Error(t('api.uploadFailed', { status: res.status, msg: text }));
    }
    return true;
}

/**
 * 流式直传 R2 对象并带精确进度反馈（基于 XMLHttpRequest）
 * 零 JS 内存占用，直接将 File 对象交给底层网络栈
 */
export function uploadR2ObjectWithProgress({ bucketName, key, file, onProgress, signal }) {
    return new Promise((resolve, reject) => {
        const url = `/api/cf/accounts/${credentials.accountId}/r2/buckets/${bucketName}/objects/${encodeURIComponent(key)}`;
        const xhr = new XMLHttpRequest();

        xhr.open('PUT', url, true);
        Object.entries(authHeaders()).forEach(([k, v]) => xhr.setRequestHeader(k, v));
        xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');

        let lastTime = Date.now();
        let lastLoaded = 0;
        let currentSpeed = 0;

        if (xhr.upload && onProgress) {
            xhr.upload.onprogress = (event) => {
                if (event.lengthComputable) {
                    const now = Date.now();
                    const timeDiff = (now - lastTime) / 1000;
                    if (timeDiff >= 0.3) {
                        currentSpeed = (event.loaded - lastLoaded) / timeDiff;
                        lastTime = now;
                        lastLoaded = event.loaded;
                    }
                    onProgress({
                        loaded: event.loaded,
                        total: event.total,
                        percent: Math.min(100, Math.round((event.loaded / event.total) * 100)),
                        speed: currentSpeed
                    });
                }
            };
        }

        xhr.onload = () => {
            if (xhr.status >= 200 && xhr.status < 300) {
                resolve({ success: true, key });
            } else {
                let errMsg = `HTTP ${xhr.status}`;
                try {
                    const json = JSON.parse(xhr.responseText);
                    if (json.errors && json.errors.length) {
                        errMsg = json.errors.map(e => e.message).join('; ');
                    }
                } catch (e) {
                    if (xhr.responseText) {
                        errMsg += `: ${xhr.responseText.slice(0, 150)}`;
                    }
                }
                reject(new Error(errMsg));
            }
        };

        xhr.onerror = () => {
            reject(new Error(t('api.networkError')));
        };

        xhr.onabort = () => {
            reject(new DOMException(t('api.uploadCancelled'), 'AbortError'));
        };

        if (signal) {
            signal.addEventListener('abort', () => {
                xhr.abort();
            });
        }

        xhr.send(file);
    });
}

export async function deleteR2Object(bucketName, key) {
    const url = `/api/cf/accounts/${credentials.accountId}/r2/buckets/${bucketName}/objects/${encodeURIComponent(key)}`;
    const options = {
        method: 'DELETE',
        headers: {
            ...authHeaders()
        }
    };
    const res = await fetch(url, options);
    if (!res.ok) {
        const text = await res.text();
        throw new Error(t('api.deleteFailed', { msg: text }));
    }
    return true;
}


// 重命名文件 (交由服务端接口一次性完成同名检查、S3 云端 CopyObject、删旧文件与 D1 路径更新)
export async function renameR2Object(bucketName, oldKey, newKey, dbId = null) {
    if (oldKey === newKey) return true;

    const res = await fetch('/api/r2/rename-object', {
        method: 'POST',
        headers: {
            ...authHeaders(),
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({ bucketName, oldKey, newKey, dbId })
    });

    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.success) {
        const msg = data?.error || data?.errors?.[0]?.message || `HTTP ${res.status}`;
        throw new Error(msg);
    }
    return true;
}

// 移动文件到目标目录 (Move File)
export async function moveR2Object(bucketName, oldKey, targetDir, dbId = null) {
    const fileName = oldKey.split('/').pop();
    const cleanTargetDir = targetDir.replace(/^\/+/, '').replace(/\/+$/, '');
    const newKey = cleanTargetDir ? `${cleanTargetDir}/${fileName}` : fileName;
    
    return await renameR2Object(bucketName, oldKey, newKey, dbId);
}

// 重命名文件夹 (交由服务端接口一次性完成 S3 云端批量复制、删除旧对象与 D1 路径更新)
export async function renameR2Folder(bucketName, oldPrefix, newPrefix, dbId = null) {
    if (oldPrefix === newPrefix) return true;

    const res = await fetch('/api/r2/rename-folder', {
        method: 'POST',
        headers: {
            ...authHeaders(),
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({ bucketName, oldPrefix, newPrefix, dbId })
    });

    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.success) {
        const msg = data?.error || data?.errors?.[0]?.message || `HTTP ${res.status}`;
        throw new Error(msg);
    }
    return true;
}

// 删除文件夹 (批量删除该前缀下的所有对象与目录占位符)
export async function deleteR2Folder(bucketName, prefix) {
    const { objects } = await listR2Objects(bucketName, prefix);

    for (const obj of objects) {
        if (obj.key) {
            await deleteR2Object(bucketName, obj.key);
        }
    }

    // 同时清理可能存在的目录自身占位对象（如 "folder/" 或 "folder"）
    try {
        await deleteR2Object(bucketName, prefix);
    } catch (e) {}
    try {
        if (prefix.endsWith('/')) {
            await deleteR2Object(bucketName, prefix.slice(0, -1));
        }
    } catch (e) {}

    return true;
}

// ============================================
// Cloudflare Workers KV 键值存储 API 封装
// ============================================

export async function fetchKvNamespaces() {
    return await cfRequest('/storage/kv/namespaces');
}

export async function getKvValue(namespaceId, keyName) {
    const url = `/api/cf/accounts/${credentials.accountId}/storage/kv/namespaces/${namespaceId}/values/${encodeURIComponent(keyName)}`;
    const res = await fetch(url, {
        method: 'GET',
        headers: {
            ...authHeaders()
        }
    });

    if (res.status === 404) {
        return null; // Key 尚不存在
    }
    if (!res.ok) {
        const text = await res.text();
        throw new Error(t('api.kvReadFailed', { status: res.status, msg: text }));
    }
    return await res.text();
}

export async function putKvValue(namespaceId, keyName, valueString) {
    const url = `/api/cf/accounts/${credentials.accountId}/storage/kv/namespaces/${namespaceId}/values/${encodeURIComponent(keyName)}`;
    const res = await fetch(url, {
        method: 'PUT',
        headers: {
            ...authHeaders(),
            'Content-Type': 'text/plain; charset=utf-8'
        },
        body: typeof valueString === 'string' ? valueString : JSON.stringify(valueString)
    });

    const text = await res.text();
    let data;
    try {
        data = JSON.parse(text);
    } catch (e) {
        if (!res.ok) throw new Error(t('api.kvWriteFailedDetail', { status: res.status, msg: text }));
        return true;
    }

    if (!res.ok || (data && data.success === false)) {
        throw new Error(data?.errors?.[0]?.message || t('api.kvWriteFailed', { status: res.status }));
    }
    return true;
}
