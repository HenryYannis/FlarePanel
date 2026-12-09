import {
    requireAdmin,
    configuredAccountId,
    bearerToken,
    jsonResponse,
    errorResponse
} from '../../../lib/admin-auth.js';
import { ServerR2S3Client } from '../../../lib/r2-s3.js';

// ============================================
// 服务端 R2 文件夹云端重命名 / 批量迁移接口
// 在 Cloudflare 服务端直接通过 S3 CopyObject + DeleteObject 完成，不经过浏览器流量
// ============================================

const CORS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, Accept-Language'
};

export async function onRequest(context) {
    const { request, env } = context;

    if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: CORS });
    }

    if (request.method !== 'POST') {
        return errorResponse(request, 405, 'METHOD_NOT_ALLOWED', {}, CORS);
    }

    const denied = await requireAdmin(request, env, 'r2');
    if (denied) {
        for (const [k, v] of Object.entries(CORS)) denied.headers.set(k, v);
        return denied;
    }

    const accessKeyId = (env.R2_ACCESS_KEY_ID || '').trim();
    const secretAccessKey = (env.R2_SECRET_ACCESS_KEY || '').trim();
    if (!accessKeyId || !secretAccessKey) {
        return errorResponse(request, 400, 'S3_NOT_CONFIGURED', {}, CORS);
    }

    let body;
    try {
        body = await request.json();
    } catch (e) {
        return errorResponse(request, 400, 'R2_INVALID_PARAMS', {}, CORS);
    }

    const bucketName = String(body?.bucketName || '').trim();
    const oldPrefix = String(body?.oldPrefix || '');
    const newPrefix = String(body?.newPrefix || '');
    const dbId = body?.dbId ? String(body.dbId).trim() : '';

    if (!bucketName || !oldPrefix || !newPrefix) {
        return errorResponse(request, 400, 'R2_INVALID_PARAMS', {}, CORS);
    }

    if (oldPrefix === newPrefix) {
        return jsonResponse({ success: true, movedCount: 0 }, 200, CORS);
    }

    const accountId = configuredAccountId(env);
    const s3 = new ServerR2S3Client({ accountId, accessKeyId, secretAccessKey });

    try {
        // 目标文件夹下已有任何对象时不合并，避免同名覆盖
        const existing = await s3.listObjectsV2(bucketName, newPrefix, 1);
        if (existing.length > 0) {
            return errorResponse(request, 409, 'R2_TARGET_FOLDER_EXISTS', { prefix: newPrefix }, CORS);
        }

        const keys = await s3.listObjectsV2(bucketName, oldPrefix);
        const CONCURRENCY = 3;
        let nextIndex = 0;
        let movedCount = 0;

        async function worker() {
            while (nextIndex < keys.length) {
                const oldKey = keys[nextIndex++];
                const newKey = newPrefix + oldKey.slice(oldPrefix.length);
                await s3.copyObject(bucketName, oldKey, newKey);
                await s3.deleteObject(bucketName, oldKey);
                movedCount++;
            }
        }

        await Promise.all(
            Array.from({ length: Math.min(CONCURRENCY, keys.length) }, worker)
        );

        // 同步更新 D1 下载统计路径（单条 SQL 批量更新前缀，非致命）
        if (dbId && movedCount > 0) {
            const cfToken = bearerToken(request);
            try {
                await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${dbId}/query`, {
                    method: 'POST',
                    headers: {
                        'Authorization': `Bearer ${cfToken}`,
                        'Content-Type': 'application/json'
                    },
                    body: JSON.stringify({
                        sql: 'UPDATE file_downloads SET file_path = ? || SUBSTR(file_path, ? + 1) WHERE SUBSTR(file_path, 1, ?) = ?',
                        params: [newPrefix, oldPrefix.length, oldPrefix.length, oldPrefix]
                    })
                });
            } catch (dbErr) {
                console.warn('Failed to update D1 download record paths (non-fatal):', dbErr);
            }
        }

        return jsonResponse({ success: true, movedCount }, 200, CORS);
    } catch (err) {
        return errorResponse(request, 500, 'R2_FOLDER_RENAME_FAILED', { msg: err.message }, CORS);
    }
}
