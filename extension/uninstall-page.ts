// 扩展卸载确认页脚本：由 uninstall.html 以经典脚本加载，打包为 IIFE，
// 不能出现顶层 export/import 语句，也不要 import 任何模块（保持自包含）。
//
// 为什么卸载必须在点击回调里做：Chrome 强制要求 chrome.management.uninstall 必须处于
// 真实用户手势（transient user activation）上下文，Service Worker 的消息上下文没有手势，
// 后台直接调用必报 "requires a user gesture"（showConfirmDialog: true 也一样）。

function requireElement(elementId: string): HTMLElement {
  const element = document.getElementById(elementId)
  if (!element) {
    throw new Error(`missing element: #${elementId}`)
  }
  return element
}

function requireButton(buttonId: string): HTMLButtonElement {
  const element = document.getElementById(buttonId)
  if (!(element instanceof HTMLButtonElement)) {
    throw new Error(`missing button: #${buttonId}`)
  }
  return element
}

function closeSelfTab(): void {
  const closeWithWindow = (): void => {
    try {
      window.close()
    } catch {
      // 部分上下文拒绝脚本关闭标签页，忽略即可。
    }
  }

  try {
    chrome.tabs.getCurrent((tab) => {
      const tabId = tab?.id
      if (typeof tabId === 'number') {
        try {
          void chrome.tabs.remove(tabId).catch(() => {
            closeWithWindow()
          })
        } catch {
          closeWithWindow()
        }
        return
      }
      closeWithWindow()
    })
  } catch {
    closeWithWindow()
  }
}

void (async () => {
  try {
    const statusEl = requireElement('status-text')
    const targetIdEl = requireElement('target-id')
    const targetNameEl = requireElement('target-name')
    const targetMetaEl = requireElement('target-meta')
    const confirmButton = requireButton('confirm-uninstall')
    const cancelButton = requireButton('cancel-uninstall')

    cancelButton.addEventListener('click', () => {
      closeSelfTab()
    })

    const targetId = (new URLSearchParams(location.search).get('id') ?? '').trim()
    targetIdEl.textContent = targetId || '（未提供）'

    if (!targetId) {
      statusEl.textContent = '缺少目标扩展 id，无法卸载。'
      confirmButton.disabled = true
      return
    }
    if (targetId === chrome.runtime.id) {
      statusEl.textContent = '不能卸载 autobrowser 自身扩展。'
      confirmButton.disabled = true
      return
    }

    try {
      const info = await chrome.management.get(targetId)
      targetNameEl.textContent = info.name
      targetMetaEl.textContent = `版本 ${info.version} · ${info.enabled ? '已启用' : '已禁用'} · installType: ${info.installType}`
    } catch {
      statusEl.textContent = '该扩展当前未安装（可能已被卸载）。'
      confirmButton.disabled = true
      return
    }

    statusEl.textContent = '等待点击「确认卸载」按钮'

    confirmButton.addEventListener('click', () => {
      // 立刻禁用防重复点击；这些同步状态更新不会中断 user activation。
      confirmButton.disabled = true
      statusEl.textContent = '正在卸载…'

      // 点击回调里必须直接进入卸载：chrome.management.uninstall 是本闭包里第一个 await，
      // 在点击事件的同步调用栈里就发起调用，才能保住 Chrome 的 transient user activation；
      // 若先 await 其它耗时操作再调用，Chrome 会报 "requires a user gesture"。
      void (async () => {
        try {
          await chrome.management.uninstall(targetId, { showConfirmDialog: false })
          statusEl.textContent = '已卸载，正在关闭页面…'
          window.setTimeout(() => {
            closeSelfTab()
            // 标签页若未能被脚本关闭（或关闭尚未生效），兜底提示用户手动关闭。
            window.setTimeout(() => {
              statusEl.textContent = '已卸载完成，可关闭此标签页'
            }, 300)
          }, 600)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          statusEl.textContent = `卸载失败：${message}（可重试，或手动到 chrome://extensions 移除该扩展）`
          confirmButton.disabled = false
        }
      })()
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const statusEl = document.getElementById('status-text')
    if (statusEl) {
      statusEl.textContent = `页面初始化失败：${message}`
    }
  }
})()
