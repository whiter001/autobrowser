import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { isRecord, type CommandResponse } from './client.js'

/**
 * eval 的 --output 是客户端侧落盘选项，路径按当前工作目录解析，不发给 relay/扩展。
 */
export function resolveEvalOutputPath(output: string): string {
  return path.resolve(output)
}

/**
 * eval 大结果落盘：把完整 result 写成 2 空格缩进的 JSON（末尾换行），只回小型摘要。
 * 响应失败时不写文件，原样返回 payload。
 */
export async function writeEvalResultToFile(
  payload: CommandResponse,
  outputPath: string,
  extraMeta?: Record<string, unknown>,
): Promise<CommandResponse> {
  if (payload.ok === false) {
    return payload
  }

  // 脚本常用 `return JSON.stringify(...)` 返回结果，直接落盘会得到带引号转义的字符串字面量，
  // 调用方还得再 JSON.parse 一次。能解析成对象/数组的字符串先解包再写盘，避免双重编码；
  // 纯文本与原始标量（数字/字符串/null）仍按字符串落盘，保证输出文件始终是合法 JSON。
  let stored: unknown = payload.result ?? null
  let unwrappedJsonString = false
  if (typeof payload.result === 'string') {
    const parsed = tryParseJson(payload.result)
    if (isRecord(parsed) || Array.isArray(parsed)) {
      stored = parsed
      unwrappedJsonString = true
    }
  }

  const content = `${JSON.stringify(stored, null, 2)}\n`
  await writeFile(outputPath, content, 'utf8')

  // 扩展会把命令级 meta（目标标签页、对话框/仿真状态等）挂在对象结果里；
  // 正文被移到文件后，这些执行上下文仍要留在返回值上。
  // 字符串/标量结果挂不上对象 meta（scriptFile 也由调用方从 extraMeta 传入），这里合并进摘要 meta。
  const resultMeta =
    isRecord(payload.result) && isRecord(payload.result.meta) ? payload.result.meta : {}
  const mergedMeta = { ...resultMeta, ...extraMeta }

  return {
    ...payload,
    result: {
      path: outputPath,
      format: 'json',
      bytes: Buffer.byteLength(content, 'utf8'),
      ...(unwrappedJsonString ? { unwrappedJsonString: true } : {}),
      ...(Object.keys(mergedMeta).length > 0 ? { meta: mergedMeta } : {}),
    },
  }
}

function tryParseJson(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}
