import {
    requireAdmin,
    configuredAccountId,
    bearerToken,
    jsonResponse,
    errorResponse
} from '../../../lib/admin-auth.js';
import { ServerR2S3Client } from '../../../lib/r2-s3.js';

// ============================================
// 服务端 R2 单文件云端重命名 / 移动接口
// 浏览器只需发 1 次请求，检查同名、S3 复制、删旧文件、更新 D1 全在服务端完成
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
    const oldKey = String(body?.oldKey || '');
    const newKey = String(body?.newKey || '');
    const dbId = body?.dbId ? String(body.dbId).trim() : '';

    if (!bucketName || !oldKey || !newKey) {
        return errorResponse(request, 400, 'R2_INVALID_PARAMS', {}, CORS);
    }

    if (oldKey === newKey) {
        return jsonResponse({ success: true }, 200, CORS);
    }

    const accountId = configuredAccountId(env);
    const s3 = new ServerR2S3Client({ accountId, accessKeyId, secretAccessKey });

    try {
        if (await s3.objectExists(bucketName, newKey)) {
            return errorResponse(request, 409, 'R2_TARGET_EXISTS', { key: newKey }, CORS);
        }

        await s3.copyObject(bucketName, oldKey, newKey);

        // 删除旧文件与更新 D1 统计互不依赖，并行执行节省往返
        const tasks = [s3.deleteObject(bucketName, oldKey)];
        if (dbId) {
            const cfToken = bearerToken(request);
            tasks.push(
                fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${dbId}/query`, {
                    method: 'POST',
                    headers: {
                        'Authorization': `Bearer ${cfToken}`,
                        'Content-Type': 'application/json'
                    },
                    body: JSON.stringify({
                        sql: 'UPDATE file_downloads SET file_path = ? WHERE file_path = ?',
                        params: [newKey, oldKey]
                    })
                }).catch((dbErr) => {
                    console.warn('Failed to update D1 download record path (non-fatal):', dbErr);
                })
            );
        }
        await Promise.all(tasks);

        return jsonResponse({ success: true }, 200, CORS);
    } catch (err) {
        return errorResponse(request, 500, 'R2_RENAME_FAILED', { msg: err.message }, CORS);
    }
}
