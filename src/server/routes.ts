import { htmlResponse, jsonResponse, textResponse } from '../node/protocol.js'
import { ResponseUploadError } from '../node/response-upload.js'
import { FileUploadError } from '../node/file-upload.js'
import {
  normalizeErrorEnvelope,
  projectErrorEnvelope,
  type ErrorEnvelope,
  type ErrorResponseFields,
} from '../core/error-envelope.js'
import type { Runtime } from '../node/runtime.js'
import type { ErrorWithCode } from '../node/runtime-types.js'
import { connectPage } from './connect-page.js'

/**
 * relay / IPC 的路由与上传处理。
 *
 * 路由只做协议适配（Host 校验、Bearer 鉴权、上传分段、IPC 命令分发），
 * 错误响应体统一经 core 的错误封套构造，不在路由层重复推导字段。
 */

export interface RelaySocketData {
  extensionId: string | null
  userAgent: string | null
  version: string | null
}

function readBearerToken(request: Request): string {
  const authorization = request.headers.get('authorization') || ''
  const match = /^Bearer\s+(.+)$/i.exec(authorization)
  return match?.[1]?.trim() || ''
}

function validateHost(request: Request, listenerPort: number | undefined): Response | null {
  const host = request.headers.get('host') || ''
  const match = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::([1-9]\d{0,4}))?$/i.exec(host)
  if (!match || Number(match[1] || 80) !== listenerPort) {
    return textResponse('forbidden host', { status: 403 })
  }
  return null
}

/** 路由层错误体统一走 core 封套后投影，字段集合与 CLI / 扩展一致。 */
function buildRouteErrorBody(error: unknown): ErrorResponseFields {
  return projectErrorEnvelope(normalizeErrorEnvelope(error, { fallbackCode: 'COMMAND_FAILED' }))
}

function unauthorizedResponse(): Response {
  return jsonResponse(
    { ok: false, error: buildRouteErrorBody({ message: 'unauthorized', code: 'UNAUTHORIZED' }) },
    { status: 401 },
  )
}

// token 不出现在公开端点，只在已鉴权的 /command status 中返回
function publicSnapshot(runtime: Runtime) {
  const { token: _token, ...publicStatus } = runtime.snapshot()
  return publicStatus
}

interface UploadRouteErrorLike extends Error {
  code: string
  httpStatus: number
  receivedBytes?: number | undefined
}

interface UploadRouteProgress {
  receivedBytes: number
  totalBytes: number
}

export interface UploadRouteHandler {
  /** 路径命中时返回 transferId，否则返回 null。 */
  match: (pathname: string) => string | null
  handle: (request: Request, transferId: string) => Promise<Response>
}

/**
 * responses 与 files 上传路由同构：GET 查偏移、POST 执行上传、其它方法 405，
 * 异常统一包装成对应错误类并按 httpStatus 返回错误 JSON。
 */
function createUploadRouteHandler<Offset, Result extends UploadRouteProgress>(options: {
  pathPattern: RegExp
  offset: (transferId: string) => Offset
  upload: (transferId: string, request: Request) => Promise<Result>
  toError: (error: unknown) => UploadRouteErrorLike
}): UploadRouteHandler {
  return {
    match(pathname) {
      return options.pathPattern.exec(pathname)?.[1] ?? null
    },
    async handle(request, transferId) {
      try {
        if (request.method === 'GET') {
          return jsonResponse({ ok: true, result: options.offset(transferId) })
        }
        if (request.method === 'POST') {
          const result = await options.upload(transferId, request)
          return jsonResponse(
            { ok: true, result },
            { status: result.receivedBytes === result.totalBytes ? 200 : 202 },
          )
        }
        return textResponse('method not allowed', { status: 405 })
      } catch (error) {
        const uploadError = options.toError(error)
        return jsonResponse(
          {
            ok: false,
            error: buildRouteErrorBody({
              message: uploadError.message,
              code: uploadError.code,
            }),
            receivedBytes: uploadError.receivedBytes,
          },
          { status: uploadError.httpStatus },
        )
      }
    },
  }
}

export function createUploadRoutes(runtime: Runtime): UploadRouteHandler[] {
  return [
    createUploadRouteHandler({
      pathPattern: /^\/responses\/([A-Za-z0-9_-]{16,128})$/,
      offset: (transferId) => runtime.responseUploadOffset(transferId),
      upload: (transferId, request) => runtime.uploadResponse(transferId, request),
      toError: (error) =>
        error instanceof ResponseUploadError
          ? error
          : new ResponseUploadError('Response upload failed', 500),
    }),
    createUploadRouteHandler({
      pathPattern: /^\/files\/([A-Za-z0-9_-]{16,128})$/,
      offset: (transferId) => runtime.fileUploadOffset(transferId),
      upload: (transferId, request) => runtime.uploadFile(transferId, request),
      toError: (error) =>
        error instanceof FileUploadError ? error : new FileUploadError('File upload failed', 500),
    }),
  ]
}

/** IPC 命令失败的统一封套（字段推导与扩展/CLI 共用 core 入口）。 */
export function buildCommandErrorEnvelope(error: unknown): ErrorEnvelope {
  return normalizeErrorEnvelope(error, { fallbackCode: 'COMMAND_FAILED' })
}

/** IPC 失败响应体：error 封套之外，把 details 里保留的已完成结果透出为顶层 result。 */
export function buildCommandErrorBody(error: unknown): {
  ok: false
  result?: unknown
  error: ErrorResponseFields
} {
  const envelope = buildCommandErrorEnvelope(error)
  return {
    ok: false,
    ...('result' in envelope ? { result: envelope.result } : {}),
    error: projectErrorEnvelope(envelope),
  }
}

export function createRelayFetchHandler(options: {
  runtime: Runtime
  uploadRoutes: UploadRouteHandler[]
  extensionId?: string | null | undefined
}): (request: Request, server: Bun.Server<RelaySocketData>) => Promise<Response | undefined> {
  const { runtime, uploadRoutes } = options
  return async (request, server) => {
    const invalidHost = validateHost(request, server.port)
    if (invalidHost) {
      return invalidHost
    }
    const url = new URL(request.url)

    for (const route of uploadRoutes) {
      const transferId = route.match(url.pathname)
      if (!transferId) continue
      if (readBearerToken(request) !== runtime.runtime.token) return unauthorizedResponse()
      return await route.handle(request, transferId)
    }

    if (url.pathname === '/ws') {
      if (url.searchParams.get('token') !== runtime.runtime.token) {
        return textResponse('unauthorized', { status: 401 })
      }

      const upgraded = server.upgrade(request, {
        data: {
          extensionId: url.searchParams.get('extensionId') || null,
          userAgent: request.headers.get('user-agent'),
          version: url.searchParams.get('version') || null,
        },
      })

      return upgraded ? undefined : textResponse('upgrade failed', { status: 400 })
    }

    if (url.pathname === '/connect' || url.pathname === '/') {
      // 只有带正确 token 的请求才拿到凭证页；无凭证访问得到脱敏版本，并且不缓存。
      const revealToken = url.searchParams.get('token') === runtime.runtime.token
      return htmlResponse(connectPage(runtime.snapshot(), options.extensionId, { revealToken }), {
        headers: { 'cache-control': 'no-store' },
      })
    }

    if (url.pathname === '/status') {
      return jsonResponse(publicSnapshot(runtime))
    }

    return textResponse('not found', { status: 404 })
  }
}

export function createIpcFetchHandler(options: {
  runtime: Runtime
  requestShutdown: () => void
}): (request: Request, server: Bun.Server<undefined>) => Response | Promise<Response> {
  const { runtime } = options
  return (request, server) => {
    const invalidHost = validateHost(request, server.port)
    if (invalidHost) {
      return invalidHost
    }
    const url = new URL(request.url)

    if (url.pathname === '/status' && request.method === 'GET') {
      return jsonResponse(publicSnapshot(runtime))
    }

    if (url.pathname === '/shutdown' && request.method === 'POST') {
      if (readBearerToken(request) !== runtime.runtime.token) {
        return unauthorizedResponse()
      }

      options.requestShutdown()
      return jsonResponse({ ok: true, result: { stopping: true } })
    }

    if (url.pathname === '/command' && request.method === 'POST') {
      if (readBearerToken(request) !== runtime.runtime.token) {
        return unauthorizedResponse()
      }

      return request
        .json()
        .then(async (body: unknown) => {
          const data = body as {
            command?: string
            args?: Record<string, unknown>
          } | null
          const command = String(data?.command || '').trim()
          const args = data?.args && typeof data.args === 'object' ? data.args : {}

          if (!command) {
            return jsonResponse(
              { ok: false, error: buildRouteErrorBody(new Error('missing command')) },
              { status: 400 },
            )
          }

          if (command === 'status') {
            return jsonResponse({ ok: true, result: runtime.snapshot() })
          }

          try {
            const result = await runtime.dispatchCommand(command, args)
            return jsonResponse({ ok: true, result })
          } catch (error) {
            const err = error as ErrorWithCode
            runtime.setError(err.message)
            return jsonResponse(buildCommandErrorBody(error), { status: 500 })
          }
        })
        .catch((error: Error) =>
          jsonResponse({ ok: false, error: buildRouteErrorBody(error) }, { status: 400 }),
        )
    }

    return textResponse('not found', { status: 404 })
  }
}
