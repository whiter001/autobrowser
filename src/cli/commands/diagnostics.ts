import { mkdtemp, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { CliUsageError } from '../cli-error.js'
import { isRecord } from '../client.js'
import { parseOptionalNumberArg, parsePaginationArgs } from '../parse.js'
import { createActionCommand, parseOrThrow, requestAndWrite, throwCommandError } from './shared.js'
import { COMMAND_ACTIONS } from './actions.js'
import type { CommandContext, CommandRegistry } from './types.js'

async function resolveTracePath(outputPath: string | null): Promise<string> {
  if (outputPath) return outputPath
  const directory = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-tracing-'))
  return path.join(directory, `trace-${Date.now()}.json`)
}

async function handleTracing(rest: string[], context: CommandContext): Promise<number | void> {
  // switch 分支集合就是 tracing 的实现面，测试会拿它和 action 表核对。
  const tracingAction = rest[0]
  switch (tracingAction) {
    case 'start':
    case 'status': {
      if (rest.length > 1)
        return throwCommandError(`unexpected argument for tracing ${tracingAction}: ${rest[1]}`)
      await requestAndWrite(context, 'tracing', { action: tracingAction })
      return 0
    }
    case 'stop': {
      if (rest.length > 2)
        return throwCommandError(`unexpected extra argument for tracing stop: ${rest[2]}`)
      const payload = await context.requestCommand(context.flags.server, 'tracing', {
        action: tracingAction,
      })
      if (payload.ok === false) {
        context.writeResult(payload)
        return 1
      }
      if (!isRecord(payload.result) || typeof payload.result.data !== 'string')
        return throwCommandError('tracing stop returned no trace data')
      const { data, ...summary } = payload.result
      const outputPath = await resolveTracePath(rest[1] || null)
      await writeFile(outputPath, data, summary.base64Encoded === true ? 'base64' : 'utf8')
      context.writeResult({ ...payload, result: { ...summary, path: outputPath } })
      return 0
    }
    default:
      return throwCommandError(`unsupported tracing action: ${tracingAction || '(empty)'}`)
  }
}

function readVideoOptions(rest: string[], allowed: string[]): Record<string, string> {
  const options: Record<string, string> = {}
  for (let index = 0; index < rest.length; index += 1) {
    const name = rest[index]!
    if (!allowed.includes(name)) throw new Error(`unsupported video option: ${name}`)
    const value = rest[++index]
    if (value === undefined) throw new Error(`missing value for ${name}`)
    options[name] = value
  }
  return options
}

async function resolveVideoPath(outputPath: string | null): Promise<string> {
  if (outputPath) return outputPath
  const directory = await mkdtemp(path.join(os.tmpdir(), 'autobrowser-video-'))
  return path.join(directory, `video-${Date.now()}.webm`)
}

async function handleVideo(rest: string[], context: CommandContext): Promise<number | void> {
  // switch 分支集合就是 video 的实现面，测试会拿它和 action 表核对。
  const videoAction = rest[0]
  switch (videoAction) {
    case 'status': {
      await requestAndWrite(context, 'video', { action: videoAction })
      return 0
    }
    case 'start': {
      const options = parseOrThrow(() => readVideoOptions(rest.slice(1), ['--max-duration-ms']))
      await requestAndWrite(context, 'video', {
        action: videoAction,
        ...(options['--max-duration-ms']
          ? { maxDurationMs: Number(options['--max-duration-ms']) }
          : {}),
      })
      return 0
    }
    case 'chapter': {
      const title = rest[1]
      if (!title) return throwCommandError('missing title for video chapter')
      const options = parseOrThrow(() =>
        readVideoOptions(rest.slice(2), ['--description', '--duration']),
      )
      await requestAndWrite(context, 'video', {
        action: videoAction,
        title,
        ...(options['--description'] ? { description: options['--description'] } : {}),
        ...(options['--duration']
          ? {
              durationMs: parseOptionalNumberArg(options['--duration'], 'chapter duration', 0, {
                min: 0,
                integer: true,
              }),
            }
          : {}),
      })
      return 0
    }
    case 'show-actions': {
      const options = parseOrThrow(() =>
        readVideoOptions(rest.slice(1), ['--duration', '--position', '--highlight-style']),
      )
      await requestAndWrite(context, 'video', {
        action: videoAction,
        ...(options['--duration']
          ? {
              durationMs: parseOptionalNumberArg(options['--duration'], 'callout duration', 600, {
                min: 1,
                integer: true,
              }),
            }
          : {}),
        ...(options['--position'] ? { position: options['--position'] } : {}),
        ...(options['--highlight-style'] ? { highlightStyle: options['--highlight-style'] } : {}),
      })
      return 0
    }
    case 'hide-actions': {
      await requestAndWrite(context, 'video', { action: videoAction })
      return 0
    }
    case 'stop': {
      if (rest.length > 2)
        return throwCommandError(`unexpected extra argument for video stop: ${rest[2]}`)
      const payload = await context.requestCommand(context.flags.server, 'video', {
        action: videoAction,
      })
      if (payload.ok === false) {
        context.writeResult(payload)
        return 1
      }
      if (!isRecord(payload.result) || typeof payload.result.data !== 'string')
        return throwCommandError('video stop returned no video data')
      const { data, ...summary } = payload.result
      const outputPath = await resolveVideoPath(rest[1] || null)
      await writeFile(outputPath, data, 'base64')
      let chaptersPath: string | undefined
      if (Array.isArray(summary.chapters) && summary.chapters.length) {
        chaptersPath = outputPath.replace(/\.webm$/i, '') + '.chapters.json'
        await writeFile(chaptersPath, `${JSON.stringify(summary.chapters, null, 2)}\n`)
      }
      context.writeResult({ ...payload, result: { ...summary, path: outputPath, chaptersPath } })
      return 0
    }
    default:
      return throwCommandError(`unsupported video action: ${videoAction || '(empty)'}`)
  }
}

const handleActions = createActionCommand({
  helpPath: ['actions'],
  allowed: COMMAND_ACTIONS.actions.actions,
  handle: async (rest, context, action) => {
    if (action === 'clear') {
      if (rest.length) return throwCommandError(`unexpected argument for actions clear: ${rest[0]}`)
      await requestAndWrite(context, 'actions', { action })
      return 0
    }
    const pagination = parseOrThrow(() => parsePaginationArgs(rest))
    await requestAndWrite(context, 'actions', { action, ...pagination })
    return 0
  },
})

/**
 * diagnose <commandId> [--output <path>]
 *
 * 只读控制面：把失败命令 id 交给扩展，换回失败瞬间的现场与此刻的页面状态。
 * 不会绑定标签页、不会重放目标命令，因此可以放心在失败后立刻执行。
 */
async function handleDiagnose(rest: string[], context: CommandContext): Promise<number> {
  let commandId: string | undefined
  let outputPath: string | undefined

  for (let index = 0; index < rest.length; index += 1) {
    const value = rest[index]!

    if (value === '--output') {
      const raw = rest[index + 1]
      if (raw === undefined) {
        throw new CliUsageError('missing value for --output', {
          details: { path: 'diagnose', option: '--output' },
        })
      }
      if (outputPath !== undefined) {
        throw new CliUsageError('duplicate --output', {
          details: { path: 'diagnose', option: '--output' },
        })
      }
      outputPath = raw
      index += 1
      continue
    }

    if (value.startsWith('--')) {
      throw new CliUsageError(`unsupported diagnose option: ${value}`, {
        details: { path: 'diagnose', option: value },
      })
    }

    if (commandId !== undefined) {
      throw new CliUsageError(`unexpected extra argument for diagnose: ${value}`, {
        details: { path: 'diagnose' },
      })
    }

    commandId = value
  }

  if (!commandId) {
    throw new CliUsageError('missing command id for diagnose', {
      details: { path: 'diagnose' },
      suggestedAction:
        "Run 'autobrowser diagnose <commandId>' with the id reported in the failed command's error details.",
    })
  }

  const payload = await context.requestCommand(context.flags.server, 'diagnose', { commandId })
  if (payload.ok === false) {
    // 失败不落盘：诊断文件必须是一份完整的成功诊断快照
    context.writeResult(payload)
    return 1
  }

  if (outputPath === undefined) {
    context.writeResult(payload)
    return 0
  }

  const content = `${JSON.stringify(payload.result ?? null, null, 2)}\n`
  await writeFile(outputPath, content, 'utf8')
  context.writeResult({
    ok: true,
    result: {
      path: outputPath,
      format: 'json',
      bytes: Buffer.byteLength(content, 'utf8'),
      commandId,
    },
  })
  return 0
}

export const diagnosticsCommandRegistry: CommandRegistry = {
  tracing: handleTracing,
  video: handleVideo,
  actions: handleActions,
  diagnose: handleDiagnose,
}
