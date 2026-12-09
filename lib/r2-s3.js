// ============================================
// 服务端 Cloudflare R2 S3 客户端（Pages Functions 专用）
// 直接签名并请求 https://<accountId>.r2.cloudflarestorage.com
// ============================================

async function sha256Hex(text) {
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(hash)).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function hmacSha256(key, data) {
    const cryptoKey = await crypto.subtle.importKey(
        'raw',
        typeof key === 'string' ? new TextEncoder().encode(key) : key,
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign']
    );
    const sig = await crypto.subtle.sign(
        'HMAC',
        cryptoKey,
        typeof data === 'string' ? new TextEncoder().encode(data) : data
    );
    return new Uint8Array(sig);
}

async function getSigningKey(secretAccessKey, dateStamp, region, service) {
    const kDate = await hmacSha256('AWS4' + secretAccessKey, dateStamp);
    const kRegion = await hmacSha256(kDate, region);
    const kService = await hmacSha256(kRegion, service);
    return await hmacSha256(kService, 'aws4_request');
}

function decodeXml(str) {
    return str
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'");
}

function encodeS3Path(path) {
    return '/' + path.split('/').map(encodeURIComponent).join('/');
}

export class ServerR2S3Client {
    constructor({ accountId, accessKeyId, secretAccessKey }) {
        this.accountId = accountId;
        this.accessKeyId = accessKeyId;
        this.secretAccessKey = secretAccessKey;
        this.region = 'auto';
        this.service = 's3';
        this.host = `${accountId}.r2.cloudflarestorage.com`;
    }

    async request({ method, path, queryParams = {}, headers = {} }) {
        const now = new Date();
        const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
        const dateStamp = amzDate.slice(0, 8);

        const reqHeaders = { ...headers };
        reqHeaders['host'] = this.host;
        reqHeaders['x-amz-date'] = amzDate;
        reqHeaders['x-amz-content-sha256'] = 'UNSIGNED-PAYLOAD';

        const sortedQueryKeys = Object.keys(queryParams).sort();
        const canonicalQueryString = sortedQueryKeys
            .map(k => `${encodeURIComponent(k)}=${encodeURIComponent(queryParams[k])}`)
            .join('&');

        const canonicalHeaderKeys = Object.keys(reqHeaders).map(k => k.toLowerCase()).sort();
        const canonicalHeadersStr = canonicalHeaderKeys
            .map(k => `${k}:${reqHeaders[Object.keys(reqHeaders).find(orig => orig.toLowerCase() === k)]}\n`)
            .join('');
        const signedHeadersStr = canonicalHeaderKeys.join(';');

        const canonicalUri = encodeS3Path(path);
        const canonicalRequest = [
            method.toUpperCase(),
            canonicalUri,
            canonicalQueryString,
            canonicalHeadersStr,
            signedHeadersStr,
            'UNSIGNED-PAYLOAD'
        ].join('\n');

        const credentialScope = `${dateStamp}/${this.region}/${this.service}/aws4_request`;
        const stringToSign = [
            'AWS4-HMAC-SHA256',
            amzDate,
            credentialScope,
            await sha256Hex(canonicalRequest)
        ].join('\n');

        const signingKey = await getSigningKey(this.secretAccessKey, dateStamp, this.region, this.service);
        const signatureBytes = await hmacSha256(signingKey, stringToSign);
        const signatureHex = Array.from(signatureBytes).map(b => b.toString(16).padStart(2, '0')).join('');

        reqHeaders['Authorization'] = `AWS4-HMAC-SHA256 Credential=${this.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeadersStr}, Signature=${signatureHex}`;

        const url = `https://${this.host}${canonicalUri}${canonicalQueryString ? '?' + canonicalQueryString : ''}`;
        return await fetch(url, { method, headers: reqHeaders });
    }

    async listObjectsV2(bucket, prefix, maxKeys = 1000) {
        const keys = [];
        let continuationToken = '';

        while (true) {
            const queryParams = {
                'list-type': '2',
                'prefix': prefix,
                'max-keys': String(maxKeys)
            };
            if (continuationToken) {
                queryParams['continuation-token'] = continuationToken;
            }

            const res = await this.request({ method: 'GET', path: bucket, queryParams });
            const xmlText = await res.text();
            if (!res.ok || xmlText.includes('<Error>')) {
                throw new Error(`S3 ListObjectsV2 failed (${res.status}): ${xmlText.slice(0, 300)}`);
            }

            const keyMatches = xmlText.matchAll(/<Contents>[\s\S]*?<Key>([\s\S]*?)<\/Key>[\s\S]*?<\/Contents>/g);
            for (const m of keyMatches) {
                keys.push(decodeXml(m[1]));
            }

            const isTruncated = /<IsTruncated>true<\/IsTruncated>/i.test(xmlText);
            if (!isTruncated || maxKeys === 1) break;

            const tokenMatch = xmlText.match(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/);
            if (!tokenMatch) break;
            continuationToken = decodeXml(tokenMatch[1]);
        }

        return keys;
    }

    async objectExists(bucket, key) {
        const res = await this.request({
            method: 'HEAD',
            path: `${bucket}/${key}`
        });
        if (res.status === 200) return true;
        if (res.status === 404) return false;
        throw new Error(`S3 HeadObject failed (${res.status})`);
    }

    async copyObject(bucket, sourceKey, destKey) {
        const res = await this.request({
            method: 'PUT',
            path: `${bucket}/${destKey}`,
            headers: {
                'x-amz-copy-source': encodeS3Path(`${bucket}/${sourceKey}`)
            }
        });
        const xmlText = await res.text();
        if (!res.ok || xmlText.includes('<Error>')) {
            throw new Error(`S3 CopyObject failed (${res.status}): ${xmlText.slice(0, 300)}`);
        }
        return true;
    }

    async deleteObject(bucket, key) {
        const res = await this.request({
            method: 'DELETE',
            path: `${bucket}/${key}`
        });
        if (!res.ok) {
            const text = await res.text();
            throw new Error(`S3 DeleteObject failed (${res.status}): ${text.slice(0, 300)}`);
        }
        return true;
    }
}
