import http from 'node:http'
import https from 'node:https'
import { URL } from 'node:url'

export interface WebdavRequestOptions {
  headers?: Record<string, string | number>
  body?: Buffer | string
  timeout?: number
}

export interface WebdavResponse {
  status: number
  headers: http.IncomingHttpHeaders
  body: Buffer
}

export class WebdavError extends Error {
  status?: number

  constructor(message: string, status?: number) {
    super(message)
    this.name = 'WebdavError'
    this.status = status
  }
}

export interface WebdavClientOptions {
  url: string
  username?: string
  password?: string
  timeout?: number
}

const DEFAULT_TIMEOUT = 60_000
const MAX_RESPONSE_SIZE = 200 * 1024 * 1024

const STATUS_MESSAGE: Record<number, string> = {
  400: '请求格式错误 (400)',
  401: '认证失败 (401)：请检查账号与密码（坚果云需使用「应用密码」，账号为注册邮箱）',
  403: '没有权限 (403)：请检查账号权限或应用密码授权',
  404: '远程路径不存在 (404)',
  405: '请求方法不被允许 (405)',
  409: '父目录不存在 (409)',
  423: '资源被锁定 (423)',
  429: '请求过于频繁 (429)：坚果云 WebDAV 有访问频率限制，请稍后再试',
  500: 'WebDAV 服务端错误 (500)',
  502: 'WebDAV 网关错误 (502)',
  503: 'WebDAV 服务暂不可用 (503)',
  507: '云盘空间不足 (507)',
}

export const formatHttpError = (action: string, res: WebdavResponse) => {
  const detail = STATUS_MESSAGE[res.status] ?? `HTTP ${res.status}`
  const bodyText = res.body
    .toString('utf8')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160)
  return new WebdavError(`${action}失败：${detail}${bodyText ? `（${bodyText}）` : ''}`, res.status)
}

/** 规范化 WebDAV 服务地址：校验协议并去掉末尾斜杠 */
export const normalizeBaseUrl = (url: string): string => {
  const trimmed = (url ?? '').trim()
  if (!trimmed) throw new WebdavError('请先填写 WebDAV 服务地址')
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new WebdavError('WebDAV 服务地址格式不正确，例如：https://dav.jianguoyun.com/dav/')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new WebdavError('WebDAV 服务地址必须以 http:// 或 https:// 开头')
  }
  return trimmed.replace(/\/+$/, '')
}

/** 规范化远程目录：保证以 / 开头、不以 / 结尾、不包含 . / .. 段 */
export const normalizeRemoteDir = (dir: string): string => {
  const segments = (dir ?? '')
    .replace(/\\/g, '/')
    .split('/')
    .map(segment => segment.trim())
    .filter(segment => segment && segment !== '.' && segment !== '..')
  return `/${segments.join('/')}`
}

const encodePath = (path: string): string => {
  return path
    .split('/')
    .map(segment => encodeURIComponent(segment))
    .join('/')
}

const PROPFIND_BODY = '<?xml version="1.0" encoding="utf-8"?>' +
  '<d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getcontentlength/><d:getlastmodified/></d:prop></d:propfind>'

export class WebdavClient {
  private readonly baseUrl: string
  private readonly authHeader: string
  private readonly timeout: number

  constructor(options: WebdavClientOptions) {
    this.baseUrl = normalizeBaseUrl(options.url)
    this.timeout = options.timeout ?? DEFAULT_TIMEOUT
    if (options.username) {
      const token = Buffer.from(`${options.username}:${options.password ?? ''}`).toString('base64')
      this.authHeader = `Basic ${token}`
    } else {
      this.authHeader = ''
    }
  }

  private request(method: string, remotePath: string, options: WebdavRequestOptions = {}): Promise<WebdavResponse> {
    const normalizedPath = remotePath.startsWith('/') ? remotePath : `/${remotePath}`
    const requestUrl = new URL(this.baseUrl + encodePath(normalizedPath))
    const lib = requestUrl.protocol === 'https:' ? https : http
    const headers: Record<string, string | number> = { ...(options.headers ?? {}) }
    if (this.authHeader) headers.Authorization = this.authHeader
    let payload: Buffer | null = null
    if (options.body != null) {
      payload = Buffer.isBuffer(options.body) ? options.body : Buffer.from(options.body, 'utf8')
      headers['Content-Length'] = payload.length
    }

    return new Promise<WebdavResponse>((resolve, reject) => {
      const req = lib.request(requestUrl, { method, headers }, (res) => {
        const chunks: Buffer[] = []
        let size = 0
        res.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > MAX_RESPONSE_SIZE) {
            req.destroy(new WebdavError('服务器响应数据过大'))
            return
          }
          chunks.push(chunk)
        })
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          })
        })
        res.on('error', (err) => {
          reject(err instanceof WebdavError ? err : new WebdavError(`读取响应失败：${err.message}`))
        })
      })
      req.setTimeout(options.timeout ?? this.timeout, () => {
        req.destroy(new WebdavError('WebDAV 请求超时，请检查网络或服务地址'))
      })
      req.on('error', (err) => {
        reject(err instanceof WebdavError ? err : new WebdavError(`网络请求失败：${err.message}`))
      })
      if (payload) req.write(payload)
      req.end()
    })
  }

  async propfind(remotePath = '/', depth: '0' | '1' = '0'): Promise<WebdavResponse> {
    return this.request('PROPFIND', remotePath, {
      headers: {
        Depth: depth,
        'Content-Type': 'application/xml; charset=utf-8',
      },
      body: PROPFIND_BODY,
    })
  }

  /** 测试连接与认证（对服务根路径做 PROPFIND depth 0） */
  async checkConnection(): Promise<void> {
    const res = await this.propfind('/', '0')
    if (res.status === 207 || res.status === 200) return
    throw formatHttpError('连接 WebDAV 服务', res)
  }

  /** 确保远程目录（含父级）存在，不存在则逐级 MKCOL */
  async ensureDir(dir: string): Promise<void> {
    const normalized = normalizeRemoteDir(dir)
    const segments = normalized.split('/').filter(Boolean)
    let current = ''
    for (const segment of segments) {
      current += `/${segment}`
      const check = await this.propfind(current, '0')
      if (check.status === 207 || check.status === 200) continue
      if (check.status !== 404) throw formatHttpError(`检查远程目录 ${current} `, check)
      const res = await this.request('MKCOL', current)
      if (res.status === 201 || res.status === 200 || res.status === 204 || res.status === 405) continue
      throw formatHttpError(`创建远程目录 ${current} `, res)
    }
  }

  /** 读取远程文件，不存在返回 null */
  async get(remotePath: string): Promise<Buffer | null> {
    const res = await this.request('GET', remotePath)
    if (res.status === 200) return res.body
    if (res.status === 404) return null
    throw formatHttpError(`下载 ${remotePath} `, res)
  }

  async put(remotePath: string, data: Buffer | string): Promise<void> {
    const res = await this.request('PUT', remotePath, {
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: data,
    })
    if (res.status >= 200 && res.status < 300) return
    throw formatHttpError(`上传 ${remotePath} `, res)
  }
}
