import { describe, expect, test } from 'bun:test'
import type { FindSemanticTargetOptions } from '../extension/background/page-observe-find.js'
import { stub } from './test-doubles.js'
import { serializeCommandError } from '../extension/background/errors.js'
import {
  createObserveForScreenshot,
  ObserveNode,
  ObserveInput,
  ObserveAnchor,
  ObserveFrame,
  ObserveDocument,
  expressionHarness,
} from './fixtures/page-observe-harness.js'
import type { ObservedSnapshot } from './fixtures/page-observe-harness.js'

describe('executed observation expressions', () => {
  test('find excludes password fallbacks in locate and ambiguity while retaining ordinary input values', async () => {
    const unlabeled = new ObserveInput(),
      labeled = new ObserveInput(),
      aria = new ObserveInput()
    const secret = 'find-password-must-not-leak'
    let valueReads = 0
    for (const node of [unlabeled, labeled, aria]) {
      node.type = 'password'
      node.setAttribute('type', 'password')
      node.innerText = secret
      Object.defineProperty(node, 'value', {
        get: () => {
          valueReads++
          return secret
        },
      })
    }
    labeled.id = 'find-password'
    const label = new ObserveNode('LABEL')
    label.setAttribute('for', labeled.id)
    label.innerText = 'Account password'
    aria.setAttribute('aria-label', 'Secret input')
    const ordinary = new ObserveInput()
    ordinary.value = '  Ordinary value  '
    const h = expressionHarness(new ObserveDocument([unlabeled, labeled, aria, ordinary, label]))
    const options = { strategy: 'role', role: 'textbox' }
    for (const [index, name] of [
      '',
      'Account password',
      'Secret input',
      'Ordinary value',
    ].entries()) {
      const result = await h.domain.findSemanticTarget(
        1,
        stub<FindSemanticTargetOptions>({ ...options, position: `nth=${index + 1}` }),
        null,
      )
      expect(result.match?.name).toBe(name)
      expect(result.match?.text).toBe('')
      expect(JSON.stringify(result)).not.toContain(secret)
    }
    const candidates = await h.domain.findSemanticTarget(
      1,
      stub<FindSemanticTargetOptions>({ ...options, candidates: 4 }),
      null,
    )
    expect(candidates.candidates?.map((node) => node.name)).toEqual([
      '',
      'Account password',
      'Secret input',
      'Ordinary value',
    ])
    const error = await h.domain
      .findSemanticTarget(
        1,
        stub<FindSemanticTargetOptions>({ ...options, requireUnique: true }),
        null,
      )
      .then(
        () => {
          throw new Error('expected ambiguity')
        },
        (error: unknown) => error,
      )
    const serialized = serializeCommandError(error)
    expect(serialized.code).toBe('AMBIGUOUS_TARGET')
    expect((serialized.details as { candidates: unknown[] }).candidates).toHaveLength(4)
    expect(JSON.stringify(serialized)).not.toContain(secret)
    await expect(
      h.domain.findSemanticTarget(
        1,
        stub<FindSemanticTargetOptions>({ strategy: 'text', query: secret }),
        null,
      ),
    ).rejects.toThrow('no text match found')
    expect(valueReads).toBe(0)
    // 无匹配错误可能回显查询；此前所有成功 locate/候选及歧义 payload 均不得包含密码。
    expect(JSON.stringify(h.payloads.slice(0, -1))).not.toContain(secret)
  })

  test('snapshot and find derive identical roles and names for the same DOM fixture', async () => {
    const submitLabel = new ObserveNode('SPAN')
    submitLabel.id = 'submit-label'
    submitLabel.innerText = 'Submit order'
    const button = new ObserveNode('BUTTON')
    // 显式大写 role：统一归一化后 snapshot 与 find 都必须输出小写 button
    button.setAttribute('role', 'BUTTON')
    button.setAttribute('aria-labelledby', 'submit-label')
    const emailLabel = new ObserveNode('LABEL')
    emailLabel.setAttribute('for', 'email')
    emailLabel.innerText = 'Email address'
    const email = new ObserveInput()
    email.id = 'email'
    const passwordLabel = new ObserveNode('LABEL')
    passwordLabel.setAttribute('for', 'password')
    passwordLabel.innerText = 'Account password'
    const password = new ObserveInput()
    password.id = 'password'
    password.type = 'password'
    password.setAttribute('type', 'password')
    password.value = 'secret-value'
    const menuItem = new ObserveNode('DIV')
    menuItem.setAttribute('role', 'MENUITEM')
    menuItem.setAttribute('tabindex', '0')
    menuItem.setAttribute('aria-label', 'Open menu')
    const doc = new ObserveDocument([
      submitLabel,
      button,
      emailLabel,
      email,
      passwordLabel,
      password,
      menuItem,
    ])
    const h = expressionHarness(doc)

    const snapshot = (await h.domain.snapshotTab(1, null, {
      responseFormat: 'detailed',
    })) as ObservedSnapshot
    const sortPairs = (pairs: Array<{ role?: string | null; name?: string }>) =>
      pairs
        .map((pair) => ({ role: pair.role ?? null, name: pair.name ?? '' }))
        .sort((a, b) => `${a.role}:${a.name}`.localeCompare(`${b.role}:${b.name}`))

    // 显式 role 统一小写：role="BUTTON"/"MENUITEM" 不再原样透出
    const snapshotPairs = sortPairs(snapshot.elements)
    expect(snapshotPairs).toEqual([
      { role: 'button', name: 'Submit order' },
      { role: 'menuitem', name: 'Open menu' },
      { role: 'textbox', name: 'Account password' },
      { role: 'textbox', name: 'Email address' },
    ])
    // 密码值不进入 snapshot 的名称或 value
    expect(JSON.stringify(snapshot)).not.toContain('secret-value')

    const findRoleCandidates = async (role: string) => {
      const result = await h.domain.findSemanticTarget(
        1,
        stub<FindSemanticTargetOptions>({ strategy: 'role', role, candidates: 10 }),
        null,
      )
      return result.candidates ?? []
    }
    const findPairs = sortPairs([
      ...(await findRoleCandidates('button')),
      ...(await findRoleCandidates('menuitem')),
      ...(await findRoleCandidates('textbox')),
    ])
    expect(findPairs).toEqual(snapshotPairs)
    expect(JSON.stringify(findPairs)).not.toContain('secret-value')

    // 外部 <label for> 与 aria-labelledby 的 find 匹配使用同一份名称推导
    const byLabel = await h.domain.findSemanticTarget(
      1,
      stub<FindSemanticTargetOptions>({ strategy: 'label', query: 'Email address', exact: true }),
      null,
    )
    expect(byLabel.match).toMatchObject({ role: 'textbox', name: 'Email address' })
    const byName = await h.domain.findSemanticTarget(
      1,
      stub<FindSemanticTargetOptions>({
        strategy: 'role',
        role: 'button',
        name: 'Submit order',
        exact: true,
      }),
      null,
    )
    expect(byName.match).toMatchObject({ role: 'button', name: 'Submit order' })
  })

  test('all visibility layout reads precede any ref attribute writes', async () => {
    const events: string[] = []
    const nodes = [
      new ObserveNode(),
      new ObserveInput(),
      new ObserveNode(),
      new ObserveFrame(),
      new ObserveFrame(),
    ]
    for (const [index, node] of nodes.entries()) {
      node.getBoundingClientRect = () => {
        events.push(`rect:${index}`)
        return { left: 0, top: 0, width: 20, height: 10 }
      }
      const setAttribute = node.setAttribute.bind(node)
      node.setAttribute = (key, value) => {
        if (key.startsWith('data-autobrowser-')) events.push(`write:${index}`)
        setAttribute(key, value)
      }
    }
    const doc = new ObserveDocument(nodes)
    doc.defaultView.getComputedStyle = () => {
      events.push('style')
      return { display: 'block', visibility: 'visible', opacity: '1' }
    }
    await expressionHarness(doc).domain.snapshotTab(1, null)
    const firstWrite = events.findIndex((event) => event.startsWith('write:'))
    expect(firstWrite).toBe(15)
    // 每个可见元素/frame 读两次 rect：isPageContextVisible 的可见性判定 + 坐标测量；样式仍只读一次
    expect(events.slice(0, firstWrite).filter((event) => event.startsWith('rect:'))).toHaveLength(
      10,
    )
    expect(events.slice(0, firstWrite).filter((event) => event === 'style')).toHaveLength(5)
    expect(events.slice(firstWrite)).toHaveLength(5)
    expect(events.slice(firstWrite).every((event) => event.startsWith('write:'))).toBe(true)
  })

  test('hidden document snapshots do not wait for unschedulable timers', async () => {
    const doc = Object.assign(new ObserveDocument([new ObserveNode()]), { hidden: true })
    const originalSetTimeout = globalThis.setTimeout
    let timerCalls = 0
    const mockSetTimeout = (
      _callback: TimerHandler,
      _delay?: number,
    ): ReturnType<typeof setTimeout> => {
      timerCalls++
      throw new Error('hidden document timer must not be scheduled')
    }
    Reflect.set(globalThis, 'setTimeout', mockSetTimeout)
    try {
      const result = (await expressionHarness(doc).domain.snapshotTab(1, null)) as ObservedSnapshot
      expect(result.elements).toHaveLength(1)
      expect(timerCalls).toBe(0)
    } finally {
      globalThis.setTimeout = originalSetTimeout
    }
  })

  test('hidden document finds do not wait for unschedulable timers', async () => {
    const doc = Object.assign(new ObserveDocument([new ObserveNode()]), { hidden: true })
    const originalSetTimeout = globalThis.setTimeout
    let timerCalls = 0
    const mockSetTimeout = (
      _callback: TimerHandler,
      _delay?: number,
    ): ReturnType<typeof setTimeout> => {
      timerCalls++
      throw new Error('hidden document timer must not be scheduled')
    }
    Reflect.set(globalThis, 'setTimeout', mockSetTimeout)
    try {
      const found = await expressionHarness(doc).domain.findSemanticTarget(
        1,
        stub<FindSemanticTargetOptions>({ strategy: 'role', role: 'button' }),
        null,
      )
      expect(found).toMatchObject({ found: true, match: { role: 'button' } })
      expect(timerCalls).toBe(0)
    } finally {
      globalThis.setTimeout = originalSetTimeout
    }
  })

  test('snapshot/find share monotonic element and frame counters after maximum/all deletion', async () => {
    const doc = new ObserveDocument([new ObserveNode(), new ObserveNode(), new ObserveFrame()])
    const h = expressionHarness(doc)
    const first = (await h.domain.snapshotTab(1, null)) as ObservedSnapshot
    expect(first.elements.map((e) => e.ref)).toEqual(['@e1#p1', '@e2#p1'])
    doc.nodes.pop()
    doc.nodes.pop()
    doc.nodes.push(new ObserveNode(), new ObserveFrame())
    const second = (await h.domain.snapshotTab(1, null)) as ObservedSnapshot
    expect(second.elements[1]!.ref).toBe('@e3#p1')
    expect(second.frames[0]!.ref).toBe('@f2#p1')
    doc.nodes = [new ObserveNode()]
    const found = await h.domain.findSemanticTarget(
      1,
      stub<FindSemanticTargetOptions>({ strategy: 'role', role: 'button' }),
      null,
    )
    expect(found.match!.ref).toBe('@e4#p1')
    doc.nodes = [new ObserveNode(), new ObserveFrame()]
    const last = (await h.domain.snapshotTab(1, null)) as ObservedSnapshot
    expect(last.elements[0]!.ref).toBe('@e5#p1')
    expect(last.frames[0]!.ref).toBe('@f3#p1')
  })

  test('semantic changes and removals are delivered, selected frame and new document reset baselines', async () => {
    const input = new ObserveInput(),
      anchor = new ObserveAnchor()
    const doc = new ObserveDocument([input, anchor])
    const h = expressionHarness(doc)
    await h.domain.snapshotTab(1, null)
    expect(
      ((await h.domain.snapshotTab(1, null, { changed: true })) as ObservedSnapshot).elements,
    ).toHaveLength(0)
    for (const mutate of [
      () => {
        input.checked = true
      },
      () => {
        input.disabled = true
      },
      () => {
        input.type = 'checkbox'
      },
      () => input.setAttribute('placeholder', 'new'),
      () => {
        anchor.href = '/b'
      },
    ]) {
      mutate()
      expect(
        ((await h.domain.snapshotTab(1, null, { changed: true })) as ObservedSnapshot).elements,
      ).toHaveLength(1)
    }
    doc.nodes = [anchor]
    expect(
      ((await h.domain.snapshotTab(1, null, { changed: true })) as ObservedSnapshot).removedRefs,
    ).toEqual(['@e1#p1'])
    h.documents.set('#child', new ObserveDocument([new ObserveAnchor()]))
    h.state.targeting.selectedFrames.set(1, '#child')
    expect(
      ((await h.domain.snapshotTab(1, undefined, { changed: true })) as ObservedSnapshot).full,
    ).toBe(true)
    expect(
      ((await h.domain.snapshotTab(1, undefined, { changed: true })) as ObservedSnapshot).elements,
    ).toHaveLength(0)
    h.documents.set('#child', new ObserveDocument([new ObserveAnchor()]))
    expect(
      ((await h.domain.snapshotTab(1, undefined, { changed: true })) as ObservedSnapshot).full,
    ).toBe(true)
    expect(
      ((await h.domain.snapshotTab(1, 'top', { changed: true })) as ObservedSnapshot).elements,
    ).toHaveLength(0)
  })

  test('quantity/UTF8 clipping only acknowledges delivered refs, including summaries and internal payload', async () => {
    const nodes = Array.from({ length: 260 }, () => {
      const node = new ObserveInput()
      node.setAttribute('placeholder', '界'.repeat(4000))
      node.value = '界'.repeat(4000)
      return node
    })
    const doc = new ObserveDocument(nodes)
    doc.title = '界'.repeat(100000)
    doc.body.innerText = doc.title
    for (let i = 0; i < 30; i++) {
      const frame = new ObserveFrame()
      frame.src = doc.title
      frame.title = doc.title
      const heading = new ObserveNode('H1')
      heading.id = doc.title
      heading.className = doc.title
      doc.nodes.push(frame, heading)
    }
    const h = expressionHarness(doc)
    const seen = new Set<unknown>()
    for (let i = 0; i < 20 && seen.size < 260; i++) {
      const result = (await h.domain.snapshotTab(1, null, {
        changed: true,
        responseFormat: 'detailed',
      })) as ObservedSnapshot
      expect(result.truncated).toBe(true)
      expect(new TextEncoder().encode(JSON.stringify(result)).length).toBeLessThanOrEqual(200000)
      expect(
        new TextEncoder().encode(JSON.stringify(h.payloads.at(-1))).length,
      ).toBeLessThanOrEqual(200000)
      for (const node of result.elements) {
        expect(seen.has(node.ref)).toBe(false)
        seen.add(node.ref)
      }
    }
    expect(seen.size).toBe(260)
  })

  test('write ambiguity is bounded; locate first and explicit positions remain supported', async () => {
    const doc = new ObserveDocument(Array.from({ length: 15 }, () => new ObserveNode()))
    const h = expressionHarness(doc)
    const options = { strategy: 'role', role: 'button', requireUnique: true } as const
    await expect(
      h.domain.findSemanticTarget(1, stub<FindSemanticTargetOptions>(options), null),
    ).rejects.toMatchObject({
      code: 'AMBIGUOUS_TARGET',
      candidates: expect.any(Array),
      suggestedAction: expect.stringContaining('--exact'),
    })
    expect((h.payloads.at(-1) as { candidates: unknown[] }).candidates).toHaveLength(10)
    expect(
      (
        await h.domain.findSemanticTarget(
          1,
          stub<FindSemanticTargetOptions>({ ...options, requireUnique: false }),
          null,
        )
      ).match!.ref,
    ).toBe('@e1#p1')
    expect(
      (
        await h.domain.findSemanticTarget(
          1,
          stub<FindSemanticTargetOptions>({ ...options, position: 'nth=2' }),
          null,
        )
      ).match!.ref,
    ).toBe('@e2#p1')
  })

  test('count cap pages undisclosed nodes and names resolve through shadow-root indexes', async () => {
    const nodes = Array.from({ length: 205 }, () => new ObserveNode())
    const shadowButton = new ObserveNode()
    shadowButton.setAttribute('aria-labelledby', 'shadow-label')
    const label = new ObserveNode('LABEL')
    label.id = 'shadow-label'
    label.innerText = 'Shadow Save'
    const host = new ObserveNode('DIV')
    host.shadowRoot = new ObserveDocument([shadowButton, label])
    const doc = new ObserveDocument([...nodes, host])
    const h = expressionHarness(doc)
    const first = (await h.domain.snapshotTab(1, null, {
      changed: true,
      responseFormat: 'detailed',
    })) as ObservedSnapshot
    expect(first.elements).toHaveLength(200)
    expect(first.truncated).toBe(true)
    const second = (await h.domain.snapshotTab(1, null, {
      changed: true,
      responseFormat: 'detailed',
    })) as ObservedSnapshot
    expect(second.elements).toHaveLength(6)
    expect(second.elements.at(-1)!.name).toBe('Shadow Save')
    const found = await h.domain.findSemanticTarget(
      1,
      stub<FindSemanticTargetOptions>({
        strategy: 'role',
        role: 'button',
        name: 'Shadow Save',
        exact: true,
      }),
      null,
    )
    expect(found.match!.ref).toBe(second.elements.at(-1)!.ref as string)
  })

  // 影子树里重复 id 是合法的，名称必须按 tree scope 解析，否则先出现的 label 会串到另一个 root。
  function shadowHostWithLabelledButton(labelText: string) {
    const button = new ObserveNode()
    button.setAttribute('aria-labelledby', 'action')
    const label = new ObserveNode('LABEL')
    label.id = 'action'
    label.innerText = labelText
    const host = new ObserveNode('DIV')
    host.shadowRoot = new ObserveDocument([button, label])
    return host
  }

  test('shadow roots keep identical ids in separate name scopes', async () => {
    const doc = new ObserveDocument([
      shadowHostWithLabelledButton('Save'),
      shadowHostWithLabelledButton('Delete'),
    ])
    const h = expressionHarness(doc)
    const snapshot = (await h.domain.snapshotTab(1, null, {
      responseFormat: 'detailed',
    })) as ObservedSnapshot
    expect(snapshot.elements.map((element) => element.name)).toEqual(['Save', 'Delete'])
    expect(snapshot.elements.map((element) => element.text)).toEqual(['', ''])
    for (const [index, name] of ['Save', 'Delete'].entries()) {
      const found = await h.domain.findSemanticTarget(
        1,
        stub<FindSemanticTargetOptions>({ strategy: 'exact-name', query: name, exact: true }),
        null,
      )
      expect(found.match!.ref).toBe(snapshot.elements[index]!.ref as string)
    }
  })

  test('label for associations stay inside their own shadow root', async () => {
    function shadowHostWithLabelledInput(labelText: string) {
      const input = new ObserveInput()
      input.id = 'field'
      const label = new ObserveNode('LABEL')
      label.setAttribute('for', 'field')
      label.innerText = labelText
      const host = new ObserveNode('DIV')
      host.shadowRoot = new ObserveDocument([input, label])
      return host
    }
    const doc = new ObserveDocument([
      shadowHostWithLabelledInput('Street'),
      shadowHostWithLabelledInput('City'),
    ])
    const h = expressionHarness(doc)
    const snapshot = (await h.domain.snapshotTab(1, null)) as ObservedSnapshot
    expect(snapshot.elements.map((element) => element.name)).toEqual(['Street', 'City'])
    const found = await h.domain.findSemanticTarget(
      1,
      stub<FindSemanticTargetOptions>({ strategy: 'label', query: 'City', exact: true }),
      null,
    )
    expect(found.match!.ref).toBe(snapshot.elements[1]!.ref as string)
  })

  test('same-document name references keep resolving for light DOM and shadow DOM', async () => {
    const title = new ObserveNode('H1')
    title.id = 'section-title'
    title.innerText = 'Payment details'
    const input = new ObserveInput()
    input.setAttribute('aria-labelledby', 'section-title')
    const inputLabel = new ObserveNode('LABEL')
    inputLabel.setAttribute('for', 'card-number')
    inputLabel.innerText = 'Card number'
    const cardNumber = new ObserveInput()
    cardNumber.id = 'card-number'
    const shadowInput = new ObserveInput()
    shadowInput.setAttribute('aria-label', 'Shadow field')
    const host = new ObserveNode('DIV')
    host.shadowRoot = new ObserveDocument([shadowInput])
    const doc = new ObserveDocument([title, input, inputLabel, cardNumber, host])
    const h = expressionHarness(doc)
    const snapshot = (await h.domain.snapshotTab(1, null)) as ObservedSnapshot
    expect(snapshot.elements.map((element) => element.name)).toEqual([
      'Payment details',
      'Card number',
      'Shadow field',
    ])
    const found = await h.domain.findSemanticTarget(
      1,
      stub<FindSemanticTargetOptions>({ strategy: 'label', query: 'Card number', exact: true }),
      null,
    )
    expect(found.match!.ref).toBe(snapshot.elements[1]!.ref as string)
  })

  test('nested open shadow roots feed snapshot, find text and diagnostics', async () => {
    const deepButton = new ObserveNode()
    deepButton.innerText = 'Deep Save'
    const innerHost = new ObserveNode('DIV')
    innerHost.shadowRoot = new ObserveDocument([deepButton])
    const middleButton = new ObserveNode()
    middleButton.innerText = 'Middle Save'
    const outerHost = new ObserveNode('DIV')
    outerHost.shadowRoot = new ObserveDocument([middleButton, innerHost])
    const doc = new ObserveDocument([outerHost])
    const h = expressionHarness(doc)

    const snapshot = (await h.domain.snapshotTab(1, null, {
      responseFormat: 'detailed',
    })) as ObservedSnapshot & { shadowRootsVisited?: number }
    expect(snapshot.elements.map((element) => element.text)).toEqual(['Middle Save', 'Deep Save'])
    expect(snapshot.shadowRootsVisited).toBe(2)

    const found = await h.domain.findSemanticTarget(
      1,
      stub<FindSemanticTargetOptions>({ strategy: 'text', query: 'Deep Save' }),
      null,
    )
    expect(found.match).toMatchObject({ tag: 'button', text: 'Deep Save', name: 'Deep Save' })
    expect(found.shadowRootsVisited).toBe(2)

    const missing = await h.domain
      .findSemanticTarget(
        1,
        stub<FindSemanticTargetOptions>({ strategy: 'text', query: 'Missing' }),
        null,
      )
      .catch(
        (error: unknown) => error as { code?: string; details?: unknown; suggestedAction?: string },
      )
    expect(missing.code).toBe('ELEMENT_NOT_FOUND')
    expect(missing.details).toMatchObject({ shadowRootsVisited: 2 })
    expect(missing.suggestedAction).toContain('closed roots')
  })

  test('snapshot reports open shadow roots left beyond the traversal depth cap', async () => {
    const deepest = new ObserveNode()
    deepest.innerText = 'Too Deep'
    let currentHost = new ObserveNode('DIV')
    currentHost.shadowRoot = new ObserveDocument([deepest])
    // snapshot 默认 maxDepth=25：再包 25 层宿主，最深一层的 open root 必然未访问。
    for (let index = 0; index < 25; index += 1) {
      const host = new ObserveNode('DIV')
      host.shadowRoot = new ObserveDocument([currentHost])
      currentHost = host
    }
    const h = expressionHarness(new ObserveDocument([currentHost]))

    const snapshot = (await h.domain.snapshotTab(1, null, {
      responseFormat: 'detailed',
    })) as ObservedSnapshot & {
      shadowRootsVisited?: number
      unvisitedShadowRoots?: number
    }

    expect(snapshot.elements).toHaveLength(0)
    expect(snapshot.shadowRootsVisited).toBe(25)
    expect(snapshot.unvisitedShadowRoots).toBe(1)
  })

  test('subtree snapshots enter the scope host shadow root', async () => {
    const link = new ObserveAnchor()
    link.innerText = 'Book title'
    link.href = '/book/1'
    const host = new ObserveNode('Z-BOOKCARD')
    host.id = 'card'
    host.shadowRoot = new ObserveDocument([link])
    const doc = new ObserveDocument([host])
    const h = expressionHarness(doc)

    const scoped = (await h.domain.snapshotTab(1, null, {
      selector: '#card',
      responseFormat: 'detailed',
    })) as ObservedSnapshot

    expect(scoped.elements).toHaveLength(1)
    expect(scoped.elements[0]).toMatchObject({ role: 'link', text: 'Book title', href: '/book/1' })
  })

  test('subtree snapshots resolve same-document references outside the subtree', async () => {
    const label = new ObserveNode('LABEL')
    label.id = 'panel-title'
    label.innerText = 'Shipping panel'
    const input = new ObserveInput()
    input.setAttribute('aria-labelledby', 'panel-title')
    const panel = new ObserveNode('DIV')
    panel.id = 'panel'
    panel.children = [input]
    const doc = new ObserveDocument([label, input, panel])
    const h = expressionHarness(doc)
    const scoped = (await h.domain.snapshotTab(1, null, { selector: '#panel' })) as ObservedSnapshot
    expect(scoped.elements.map((element) => element.name)).toEqual(['Shipping panel'])
  })

  test('subtree snapshots backfill out-of-subtree labels once per tree scope', async () => {
    const label = new ObserveNode('LABEL')
    label.setAttribute('for', 'field')
    label.innerText = 'Shipping panel'
    const panel = new ObserveNode('DIV')
    panel.id = 'panel'
    const inputs = Array.from({ length: 100 }, (_, index) => {
      const input = new ObserveInput()
      input.id = index === 0 ? 'field' : `field-${index}`
      panel.children.push(input)
      return input
    })
    const doc = new ObserveDocument([label, panel])
    const h = expressionHarness(doc)
    const scoped = (await h.domain.snapshotTab(1, null, {
      selector: '#panel',
      responseFormat: 'detailed',
    })) as ObservedSnapshot
    expect(scoped.elements).toHaveLength(100)
    expect(scoped.elements[0]!.name).toBe('Shipping panel')
    expect(scoped.elements.slice(1).every((element) => element.name === '')).toBe(true)
    // 100 个 input 只允许触发一次 label[for] 补全，不得逐 id 扫描 root
    expect(doc.queries).toBeLessThanOrEqual(8)
    expect(inputs).toHaveLength(100)
  })

  test('full-page name resolution keeps root queries constant as labelled candidates grow', async () => {
    const run = async (count: number) => {
      const doc = new ObserveDocument()
      for (let index = 0; index < count; index += 1) {
        const button = new ObserveNode()
        button.id = `button-${index}`
        doc.nodes.push(button)
      }
      const h = expressionHarness(doc)
      const snapshot = (await h.domain.snapshotTab(1, null, {
        responseFormat: 'detailed',
      })) as ObservedSnapshot
      expect(snapshot.elements).toHaveLength(count)
      const found = await h.domain.findSemanticTarget(
        1,
        stub<FindSemanticTargetOptions>({ strategy: 'role', role: 'button', candidates: 3 }),
        null,
      )
      expect(found.candidates).toHaveLength(Math.min(3, count))
      return doc.queries
    }
    // 覆盖整棵树的 scope 未命中即负结果，查询数与候选数量无关
    expect(await run(100)).toBe(await run(1))
  })

  test('final defensive cap bounds oversized metadata and every summary array', async () => {
    const huge = '界'.repeat(100000)
    const result = (await createObserveForScreenshot(
      {
        title: huge,
        url: huge,
        text: huge,
        elements: [],
        frames: [{ src: huge }],
        headings: [{ className: huge }],
        buttons: [{ text: huge }],
        modal: { message: huge },
        signatures: [],
      },
      [],
    ).snapshotTab(1, null)) as Record<string, unknown>
    expect(result.truncated).toBe(true)
    expect(new TextEncoder().encode(JSON.stringify(result)).length).toBeLessThanOrEqual(200000)
  })

  test('find uses two root queries independent of labelled candidates, with lazy memoized names', async () => {
    const doc = new ObserveDocument()
    for (let i = 0; i < 100; i++) {
      const node = new ObserveNode()
      node.id = `button${i}`
      node.setAttribute('aria-label', 'Save')
      node.setAttribute('aria-labelledby', 'label')
      doc.nodes.push(node)
    }
    const label = new ObserveNode('LABEL')
    label.id = 'label'
    label.innerText = 'Other'
    doc.nodes.push(label)
    const h = expressionHarness(doc)
    await h.domain.findSemanticTarget(
      1,
      stub<FindSemanticTargetOptions>({
        strategy: 'role',
        role: 'button',
        name: 'Save',
        candidates: 5,
      }),
      null,
    )
    expect(doc.queries).toBe(2)
    expect(doc.nodes[0]!.reads.get('aria-label')).toBe(1)
    expect(doc.nodes[0]!.reads.get('aria-labelledby')).toBeUndefined()
  })

  test('search executes pagination with no missing or duplicated lines', async () => {
    const doc = new ObserveDocument()
    doc.body.innerText = Array(501).fill('hit').join('\n')
    const h = expressionHarness(doc)
    const lines: number[] = []
    let startLine = 1
    for (let i = 0; i < 10; i++) {
      const result = await h.domain.searchPageText(
        1,
        { query: '/hit/g', context: 100, startLine },
        null,
      )
      expect(result.context).toBe(50)
      lines.push(
        ...result.windows.flatMap((w) =>
          w.lines.map((l) => {
            expect(l.matched).toBe(true)
            return l.line
          }),
        ),
      )
      if (!result.nextStartLine) {
        expect(result.truncated).toBe(false)
        break
      }
      expect(result.nextStartLine).toBeGreaterThan(startLine)
      startLine = result.nextStartLine
    }
    expect(lines).toEqual(Array.from({ length: 501 }, (_, i) => i + 1))
  })
})
interface ProjectedSnapshotElement {
  ref?: string
  tag?: string
  role?: string | null
  name?: string
  text?: string
  value?: string | null
  type?: string | null
  checked?: boolean | null
  disabled?: boolean
  placeholder?: string | null
  href?: string | null
  x?: number
  y?: number
}

interface ProjectedSnapshotFrame {
  ref?: string
  src?: string | null
  x?: number
  y?: number
  width?: number
  height?: number
}

interface ProjectedSnapshotHeading {
  ref?: string | null | undefined
  tag?: string
  text?: string
  id?: string | null
  className?: string | null
}

interface ProjectedSnapshotResult {
  pageEpoch?: number
  title?: string
  url?: string
  text?: string
  elements: ProjectedSnapshotElement[]
  frames: ProjectedSnapshotFrame[]
  headings: ProjectedSnapshotHeading[]
  buttons?: unknown[]
}

interface ProjectedSnapshotDelta {
  pageEpoch: number
  elements: ProjectedSnapshotElement[]
  full: boolean
  unchangedCount: number
  removedRefs: string[]
}

describe('snapshot concise projection', () => {
  function projectionDocument() {
    const button = new ObserveNode()
    button.innerText = 'Save'
    const input = new ObserveInput()
    input.setAttribute('placeholder', 'Email')
    input.value = 'a@b.c'
    const anchor = new ObserveAnchor()
    anchor.innerText = 'Detail'
    const heading = new ObserveNode('H2')
    heading.id = 'heading-id'
    heading.className = 'heading-class'
    heading.innerText = 'Section title'
    const frame = new ObserveFrame()
    frame.src = '/frame'
    const doc = new ObserveDocument([button, input, anchor, heading, frame])
    doc.body.innerText = 'Full page text body'
    return doc
  }

  test('concise normal snapshot keeps actionable fields and drops text, buttons and coordinates', async () => {
    const h = expressionHarness(projectionDocument())

    const result = (await h.domain.snapshotTab(1, null)) as ProjectedSnapshotResult

    expect(result).not.toHaveProperty('text')
    expect(result).not.toHaveProperty('buttons')
    expect(result.title).toBe('')
    expect(result.pageEpoch).toBe(1)
    expect(Object.keys(result.elements[0]!).sort()).toEqual(
      [
        'checked',
        'disabled',
        'href',
        'name',
        'placeholder',
        'ref',
        'role',
        'tag',
        'type',
        'value',
      ].sort(),
    )
    expect(result.elements[0]).toMatchObject({ tag: 'button', role: 'button', name: 'Save' })
    expect(result.frames[0]).not.toHaveProperty('x')
    expect(result.frames[0]).not.toHaveProperty('width')
    expect(result.frames[0]).toMatchObject({ src: '/frame' })
    expect(result.headings[0]).toEqual({
      ref: result.headings[0]!.ref,
      tag: 'H2',
      text: 'Section title',
    })
  })

  test('includeText adds the page text to a concise snapshot only when requested', async () => {
    const h = expressionHarness(projectionDocument())

    const withText = (await h.domain.snapshotTab(1, null, {
      includeText: true,
    })) as Record<string, unknown>

    expect(withText.text).toBe('Full page text body')
    expect(withText).not.toHaveProperty('buttons')
  })

  test('changed mode is a pure diff and ignores includeText', async () => {
    const h = expressionHarness(projectionDocument())
    await h.domain.snapshotTab(1, null, { changed: true })

    const delta = (await h.domain.snapshotTab(1, null, {
      changed: true,
      includeText: true,
    })) as Record<string, unknown>
    const changed = (await h.domain.snapshotTab(1, null, {
      changed: true,
    })) as ProjectedSnapshotDelta

    expect(Object.keys(delta).sort()).toEqual([
      'elements',
      'full',
      'pageEpoch',
      'removedRefs',
      'unchangedCount',
    ])
    expect(delta.unchangedCount).toBe(3)
    expect(delta.elements).toHaveLength(0)
    expect(new TextEncoder().encode(JSON.stringify(changed)).byteLength).toBeLessThan(1024)
  })

  test('changed elements use the concise element shape after a semantic change', async () => {
    const doc = projectionDocument()
    const h = expressionHarness(doc)
    await h.domain.snapshotTab(1, null, { changed: true })

    doc.nodes[0]!.innerText = 'Save changes'
    const delta = (await h.domain.snapshotTab(1, null, {
      changed: true,
    })) as ProjectedSnapshotDelta

    expect(delta.elements).toHaveLength(1)
    expect(delta.elements[0]).not.toHaveProperty('text')
    expect(delta.elements[0]).not.toHaveProperty('x')
    expect(delta.elements[0]).toMatchObject({ ref: '@e1#p1', name: 'Save changes' })
  })

  test('detailed keeps the legacy fields, element text and coordinates', async () => {
    const h = expressionHarness(projectionDocument())

    const result = (await h.domain.snapshotTab(1, null, {
      responseFormat: 'detailed',
    })) as ProjectedSnapshotResult

    expect(result.text).toBe('Full page text body')
    expect(result.buttons).toHaveLength(1)
    expect(result.elements[0]!.text).toBe('Save')
    expect(result.elements[0]).toHaveProperty('x')
    expect(result.frames[0]).toHaveProperty('width')
    expect(result.headings[0]).toHaveProperty('id', 'heading-id')
    expect(result.headings[0]).toHaveProperty('className', 'heading-class')
  })

  test('projection does not change the incremental baseline', async () => {
    const h = expressionHarness(projectionDocument())
    await h.domain.snapshotTab(1, null)

    const delta = (await h.domain.snapshotTab(1, null, {
      changed: true,
    })) as ProjectedSnapshotDelta

    expect(delta.full).toBe(false)
    expect(delta.elements).toHaveLength(0)
    expect(delta.unchangedCount).toBe(3)
  })
})

describe('ant design vue tree select semantics', () => {
  // Ant Design Vue TreeSelect 的节点文本容器只有 title，没有显式 role
  function antTreeNode(label: string): ObserveNode {
    const node = new ObserveNode('DIV')
    node.className =
      'ant-select-tree-node-content-wrapper ant-select-tree-node-content-wrapper-normal'
    node.setAttribute('title', label)
    node.innerText = label
    return node
  }

  test('snapshot infers treeitem and find locates it by role and name', async () => {
    const h = expressionHarness(new ObserveDocument([antTreeNode('杭州市')]))

    const snapshot = (await h.domain.snapshotTab(1, null, {
      responseFormat: 'detailed',
    })) as ObservedSnapshot
    expect(snapshot.elements).toHaveLength(1)
    expect(snapshot.elements[0]).toMatchObject({ role: 'treeitem', name: '杭州市' })
    expect(snapshot.elements[0]!.ref).toBe('@e1#p1')

    const found = await h.domain.findSemanticTarget(
      1,
      stub<FindSemanticTargetOptions>({ strategy: 'role', role: 'treeitem', name: '杭州市' }),
      null,
    )
    expect(found.match).toMatchObject({ role: 'treeitem', name: '杭州市', ref: '@e1#p1' })
  })

  test('an explicit role still wins over the treeitem inference', async () => {
    const node = antTreeNode('杭州市')
    node.setAttribute('role', 'option')
    const h = expressionHarness(new ObserveDocument([node]))

    const snapshot = (await h.domain.snapshotTab(1, null, {
      responseFormat: 'detailed',
    })) as ObservedSnapshot
    expect(snapshot.elements[0]).toMatchObject({ role: 'option', name: '杭州市' })

    await expect(
      h.domain.findSemanticTarget(
        1,
        stub<FindSemanticTargetOptions>({ strategy: 'role', role: 'treeitem' }),
        null,
      ),
    ).rejects.toMatchObject({ code: 'ELEMENT_NOT_FOUND' })
  })
})

describe('ancestor-aware visibility for snapshot and find', () => {
  type StyleOverride = { display?: string; visibility?: string; opacity?: string | number }

  function setParentNode(child: ObserveNode, parent: ObserveNode): void {
    Object.defineProperty(child, 'parentElement', { value: parent, configurable: true })
  }

  // ObserveDocument 默认 getComputedStyle 恒为可见；按节点覆写才能模拟祖先 opacity/display/visibility。
  function useNodeStyleMap(doc: ObserveDocument, styles: Map<ObserveNode, StyleOverride>): void {
    const visible = { display: 'block', visibility: 'visible', opacity: '1' }
    Reflect.set(doc.defaultView, 'getComputedStyle', (node: ObserveNode) => {
      const override = styles.get(node)
      return override ? { ...visible, ...override } : visible
    })
  }

  test('opacity, display and visibility ancestors hide descendants from snapshot and find', async () => {
    const hiddenCases: Array<{ label: string; style: StyleOverride }> = [
      { label: 'ancestor-opacity-zero', style: { opacity: '0' } },
      { label: 'ancestor-display-none', style: { display: 'none' } },
      { label: 'ancestor-visibility-hidden', style: { visibility: 'hidden' } },
      { label: 'ancestor-visibility-collapse', style: { visibility: 'collapse' } },
    ]
    const styles = new Map<ObserveNode, StyleOverride>()
    const roots: ObserveNode[] = []
    const hiddenButtons: ObserveNode[] = []
    for (const entry of hiddenCases) {
      const wrapper = new ObserveNode('DIV')
      styles.set(wrapper, entry.style)
      const button = new ObserveNode('BUTTON')
      button.innerText = entry.label
      setParentNode(button, wrapper)
      wrapper.children = [button]
      hiddenButtons.push(button)
      roots.push(wrapper)
    }
    const visibleButton = new ObserveNode('BUTTON')
    visibleButton.innerText = 'visible-button'
    roots.push(visibleButton)
    const doc = new ObserveDocument(roots)
    useNodeStyleMap(doc, styles)
    const h = expressionHarness(doc)

    const snapshot = (await h.domain.snapshotTab(1, null, {
      responseFormat: 'detailed',
    })) as ObservedSnapshot
    expect(snapshot.elements).toHaveLength(1)
    expect(JSON.stringify(snapshot.elements)).toContain('visible-button')
    expect(JSON.stringify(snapshot.elements)).not.toContain('ancestor-')

    for (const button of hiddenButtons) {
      await expect(
        h.domain.findSemanticTarget(
          1,
          stub<FindSemanticTargetOptions>({ strategy: 'text', query: button.innerText }),
          null,
        ),
      ).rejects.toMatchObject({ code: 'ELEMENT_NOT_FOUND' })
    }
    const found = await h.domain.findSemanticTarget(
      1,
      stub<FindSemanticTargetOptions>({ strategy: 'text', query: 'visible-button' }),
      null,
    )
    expect(found.match).toMatchObject({ tag: 'button' })
  })

  test('snapshot target prefers the first visible match and falls back when none is visible', async () => {
    function buildDialogDocument(hidden: { old: boolean; new: boolean }) {
      const oldDialog = new ObserveNode('DIV')
      oldDialog.className = 'el-dialog'
      oldDialog.innerText = '旧弹窗'
      const newDialog = new ObserveNode('DIV')
      newDialog.className = 'el-dialog'
      newDialog.innerText = '新弹窗'
      const oldButton = new ObserveNode('BUTTON')
      oldButton.innerText = '旧弹窗按钮'
      setParentNode(oldButton, oldDialog)
      oldDialog.children = [oldButton]
      const newButton = new ObserveNode('BUTTON')
      newButton.innerText = '新弹窗按钮'
      setParentNode(newButton, newDialog)
      newDialog.children = [newButton]
      const styles = new Map<ObserveNode, StyleOverride>()
      if (hidden.old) styles.set(oldDialog, { opacity: '0' })
      if (hidden.new) styles.set(newDialog, { opacity: '0' })
      const doc = new ObserveDocument([oldDialog, newDialog])
      useNodeStyleMap(doc, styles)
      return doc
    }

    const visibleDoc = buildDialogDocument({ old: true, new: false })
    const visibleSnapshot = (await expressionHarness(visibleDoc).domain.snapshotTab(1, null, {
      selector: '.el-dialog',
      responseFormat: 'detailed',
    })) as ObservedSnapshot & { text?: string }

    expect(visibleSnapshot.text).toBe('新弹窗')
    expect(visibleSnapshot.elements).toHaveLength(1)
    expect(JSON.stringify(visibleSnapshot.elements)).toContain('新弹窗按钮')
    expect(JSON.stringify(visibleSnapshot.elements)).not.toContain('旧弹窗按钮')

    const hiddenDoc = buildDialogDocument({ old: true, new: true })
    const fallbackSnapshot = (await expressionHarness(hiddenDoc).domain.snapshotTab(1, null, {
      selector: '.el-dialog',
      responseFormat: 'detailed',
    })) as ObservedSnapshot & { text?: string }

    // 两个都不可见时回退第一个 DOM 匹配，子元素仍因祖先 opacity:0 被排除在 elements 之外
    expect(fallbackSnapshot.text).toBe('旧弹窗')
    expect(fallbackSnapshot.elements).toHaveLength(0)
  })
})
