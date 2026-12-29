/**
 * 后台不可见标签页不推进 CSS 过渡/合成帧：Vue <transition>（如 mode="out-in" 的 fade-transform）
 * 与 Element UI 弹窗离场依赖 transitionend 才卸载旧节点/挂载新节点，标签不可见时动画冻结，
 * 旧组件会卡在 *-leave / *-leave-active 类名上，导致 snapshot/find 继续观测到已离场的 DOM。
 *
 * 本模块只生成自包含的页面表达式字符串（交给 evaluateInTabContext 在页面里执行），
 * 不引用任何模块作用域变量，也不进 scripts/lib/page-scripts.ts 的编译产物。
 */
export interface TransitionSettleResult {
  visibilityState?: string | undefined
  hidden?: boolean | undefined
  finishedAnimations?: number | undefined
}

export const BACKGROUND_TAB_TRANSITION_WARNING =
  'The tab is in the background (document.hidden=true), so CSS transitions can be frozen; pending finite animations were finished before observing the page. If the page still depends on real visibility, run "autobrowser set focus on" (makes visibilityState visible) or activate this tab.'

/**
 * 构造“把卡住的有限动画冲刷到终态”的页面内表达式。
 *
 * 关键权衡：
 * - 只在页面不可见（hidden === true 或 visibilityState !== 'visible'）时执行 finish()：
 *   可见页面正在进行的 fade-in/弹窗动画若被提前推进会改变观感与后续断言，前台必须 100% 不变。
 * - 跳过无限循环动画（loading spinner 等）与非数值 timing：finish() 会把它永久停在某一帧甚至抛错。
 * - 跳过 idle 动画：其 current time 未解析，按规范 finish() 会抛 InvalidStateError，
 *   且 idle 代表动画尚未真正启动（如 display:none 子树里的过渡），不该被强行推进。
 * - 任何异常都吞掉并返回安全对象，预冲刷失败绝不能拖垮 snapshot/find 主流程。
 */
export function buildTransitionSettleExpression(): string {
  return `(async () => {
  let finishedCount = 0;
  try {
    const visibilityState = String(document.visibilityState || '');
    const hidden = document.hidden === true;
    // 前台可见页面直接 no-op：不触碰任何动画，保持原有行为完全一致。
    if (!hidden && visibilityState === 'visible') {
      return { visibilityState, hidden: false, finishedAnimations: 0 };
    }
    if (typeof document.getAnimations !== 'function') {
      return { visibilityState, hidden, finishedAnimations: 0 };
    }
    const collectAnimations = () => {
      let list = null;
      try {
        list = document.getAnimations({ subtree: true });
      } catch (error) {
        // 旧内核的 Document.getAnimations 不接受 subtree 选项，回退到不带参数的整页查询。
        try {
          list = document.getAnimations();
        } catch (fallbackError) {
          list = null;
        }
      }
      return Array.isArray(list) ? list : [];
    };
    const isSettleable = (animation) => {
      if (!animation) return false;
      // finished 无事可做；idle 动画 current time 未解析，finish() 会抛 InvalidStateError。
      if (animation.playState === 'finished' || animation.playState === 'idle') return false;
      const effect = animation.effect;
      if (!effect) return false;
      let timing = null;
      try {
        timing =
          typeof effect.getComputedTiming === 'function'
            ? effect.getComputedTiming()
            : typeof effect.getTiming === 'function'
              ? effect.getTiming()
              : null;
      } catch (error) {
        timing = null;
      }
      if (!timing) return false;
      const duration = timing.duration;
      const iterations = timing.iterations;
      // 只推进有限时长动画：无限循环的 spinner/呼吸灯 finish() 会停在任意帧甚至抛错；
      // duration/iterations 非数值（如 'auto'）无法确认有限，也跳过。
      if (duration === Infinity || iterations === Infinity) return false;
      if (typeof duration !== 'number' || !Number.isFinite(duration)) return false;
      if (typeof iterations === 'number' && !Number.isFinite(iterations)) return false;
      return true;
    };
    // 后台标签连 finish() 后的 transitionend 也只在渲染生命周期里派发（实测 10 个宏任务后仍不触发），
    // 所以对真实 CSS transition/animation 在 finish 成功后补发一次合成结束事件，让 Vue/Element 的离场回调立即执行。
    const dispatchEndEvent = (animation) => {
      try {
        const target = animation.effect && animation.effect.target;
        if (!target || typeof target.dispatchEvent !== 'function') return;
        const prop = typeof animation.transitionProperty === 'string' ? animation.transitionProperty : '';
        const animName = typeof animation.animationName === 'string' ? animation.animationName : '';
        if (!prop && !animName) return;
        let timing = null;
        try {
          timing = animation.effect && typeof animation.effect.getComputedTiming === 'function'
            ? animation.effect.getComputedTiming()
            : null;
        } catch (e) {}
        const ms = timing && typeof timing.duration === 'number' && Number.isFinite(timing.duration)
          ? timing.duration
          : 0;
        const iters = timing && typeof timing.iterations === 'number' && Number.isFinite(timing.iterations)
          ? timing.iterations
          : 1;
        const elapsedSec = Math.max(0, (ms * iters) / 1000);
        const makeEvent = (type, keyName, name) => {
          try {
            if (type === 'transitionend' && typeof TransitionEvent === 'function') {
              return new TransitionEvent(type, { bubbles: true, cancelable: true, propertyName: name, elapsedTime: elapsedSec });
            }
            if (type === 'animationend' && typeof AnimationEvent === 'function') {
              return new AnimationEvent(type, { bubbles: true, cancelable: true, animationName: name, elapsedTime: elapsedSec });
            }
          } catch (e) {}
          const ev = new Event(type, { bubbles: true, cancelable: true });
          try { Object.defineProperty(ev, keyName, { value: name }); } catch (e) {}
          return ev;
        };
        if (prop) target.dispatchEvent(makeEvent('transitionend', 'propertyName', prop));
        if (animName) target.dispatchEvent(makeEvent('animationend', 'animationName', animName));
      } catch (error) {}
    };
    const finishAnimation = (animation) => {
      try {
        animation.finish();
        finishedCount += 1;
        dispatchEndEvent(animation);
        return true;
      } catch (error) {
        // 单个动画 finish 失败（刚被移除/时间线未就绪等）不影响其它动画与整体返回。
        return false;
      }
    };
    const hasLeaveHint = (animation) => {
      try {
        const effect = animation && animation.effect;
        const target = effect && effect.target;
        const className =
          target && typeof target.className === 'string' ? target.className : '';
        if (className.toLowerCase().includes('leave')) return true;
        const attrClass =
          target && typeof target.getAttribute === 'function'
            ? target.getAttribute('class') || ''
            : '';
        if (attrClass.toLowerCase().includes('leave')) return true;
        const id = typeof animation.id === 'string' ? animation.id : '';
        if (id.toLowerCase().includes('leave')) return true;
        const name =
          typeof animation.animationName === 'string' ? animation.animationName : '';
        return name.toLowerCase().includes('leave');
      } catch (error) {
        return false;
      }
    };
    for (const animation of collectAnimations()) {
      if (!isSettleable(animation)) continue;
      finishAnimation(animation);
    }
    // finish() 只把动画推到终态；transitionend 与 Vue nextTick 的 DOM 清理可能跨任务/微任务派发。
    // 后台标签 setTimeout 会被节流到 1s（密集节流甚至 60s），这里用 MessageChannel 宏任务让出事件循环，
    // 不触发定时器节流，再连续让出几轮微任务等 Vue nextTick 完成 DOM 挂载/卸载。
    const nextTaskTick = () => new Promise((resolve) => {
      if (typeof MessageChannel !== 'function') {
        resolve();
        return;
      }
      const channel = new MessageChannel();
      channel.port1.onmessage = () => {
        try { channel.port1.close(); } catch (e) {}
        resolve();
      };
      channel.port2.postMessage(null);
    });
    await nextTaskTick();
    for (let i = 0; i < 5; i++) await Promise.resolve();
    // 第二次轻量清理：等待期间仍残留且目标带 leave 类名的过渡（如刚挂载的离场节点）再推一次终态；
    // 只做一轮，不写循环，避免页面自身持续创建动画时卡住 snapshot。
    for (const animation of collectAnimations()) {
      if (!animation) continue;
      const state = animation.playState;
      if (state !== 'running' && state !== 'paused') continue;
      if (!isSettleable(animation)) continue;
      if (!hasLeaveHint(animation)) continue;
      finishAnimation(animation);
    }
    return {
      visibilityState: String(document.visibilityState || ''),
      hidden: document.hidden === true,
      finishedAnimations: finishedCount,
    };
  } catch (error) {
    // 预冲刷只是优化：任何异常都返回安全对象，绝不让表达式自身 reject 导致 snapshot/find 失败。
    let visibilityState = '';
    let hidden = false;
    try {
      visibilityState = String(document.visibilityState || '');
      hidden = document.hidden === true;
    } catch (innerError) {}
    return { visibilityState, hidden, finishedAnimations: finishedCount };
  }
})()`
}

/**
 * 校验页面回传的 settle 结果；任何缺失/异常形状都按空结果处理（不附加额外字段）。
 */
export function parseTransitionSettleResult(value: unknown): {
  visibilityState: string
  hidden: boolean
  finishedAnimations: number
} | null {
  if (!value || typeof value !== 'object') return null
  const source = value as Record<string, unknown>
  return {
    visibilityState: typeof source.visibilityState === 'string' ? source.visibilityState : '',
    hidden: source.hidden === true,
    finishedAnimations:
      typeof source.finishedAnimations === 'number' && Number.isFinite(source.finishedAnimations)
        ? source.finishedAnimations
        : 0,
  }
}
