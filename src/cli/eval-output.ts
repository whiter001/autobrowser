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
): Promise<CommandResponse> {
  if (payload.ok === false) {
    return payload
  }

  const content = `${JSON.stringify(payload.result ?? null, null, 2)}\n`
  await writeFile(outputPath, content, 'utf8')

  // 扩展会把命令级 meta（目标标签页、对话框/仿真状态等）挂在对象结果里；
  // 正文被移到文件后，这些执行上下文仍要留在返回值上。
  const meta = isRecord(payload.result) ? payload.result.meta : undefined

  return {
    ...payload,
    result: {
      path: outputPath,
      format: 'json',
      bytes: Buffer.byteLength(content, 'utf8'),
      ...(meta !== undefined ? { meta } : {}),
    },
  }
}
