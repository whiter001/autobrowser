import { DEFAULT_RELAY_PORT } from './shared.js'
import { createBackgroundRuntime } from './background/runtime.js'
import { createExtensionState, resetDiscardedRuntimeState } from './background/state.js'

const state = createExtensionState(DEFAULT_RELAY_PORT)
// 每次后台上下文新建（含 SW 被回收后重启）都显式清空可丢弃的运行期缓冲，
// 避免未来复用 state 或误接持久化时留下半恢复状态；诊断会标注这些状态因重启丢失。
resetDiscardedRuntimeState(state)

// 组合根只负责创建按需构造的域容器并触发启动副作用；各域的构造与依赖接线在 runtime.ts。
const runtime = createBackgroundRuntime({ state })
runtime.activateStartup()
