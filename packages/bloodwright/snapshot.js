const interactiveRoles = new Set([
  'button', 'link', 'textbox', 'searchbox', 'checkbox', 'radio', 'combobox', 'listbox',
  'option', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'switch', 'slider',
  'spinbutton', 'treeitem',
]);
const identifiableRoles = new Set(['heading', 'img', 'cell']);
const structuralRoles = new Set(['none', 'presentation', 'InlineTextBox']);

export function formatAriaTree(nodes, { interactive = false, maxNodes, maxChars } = {}) {
  for (const [name, value] of Object.entries({ maxNodes, maxChars })) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) {
      throw new Error(name + ' must be a positive integer');
    }
  }
  maxNodes ??= Infinity;
  maxChars ??= Infinity;
  const byId = new Map(nodes.map(node => [node.nodeId, node]));
  const children = new Map(nodes.map(node => [node.nodeId, new Set(node.childIds)]));
  const childIds = new Set();
  for (const node of nodes) {
    children.get(node.parentId)?.add(node.nodeId);
  }
  for (const ids of children.values()) {
    for (const id of ids) childIds.add(id);
  }

  const lines = [];
  const lineRefs = [];
  const refs = new Map();
  let chars = 0;
  let totalNodes = 0;
  const visited = new Set();
  const textChildren = (node) => {
    const texts = [];
    const pending = [children.get(node.nodeId).values()];
    while (pending.length) {
      const { value, done } = pending.at(-1).next();
      if (done) {
        pending.pop();
        continue;
      }
      const child = byId.get(value);
      if (!child) continue;
      const role = child.role?.value ?? 'none';
      if (role === 'StaticText' && !child.ignored) {
        texts.push(child);
        continue;
      }
      if (!child.ignored && !structuralRoles.has(role) && (role !== 'generic' || child.name?.value)) return null;
      pending.push(children.get(child.nodeId).values());
    }
    return texts;
  };
  const rawTextOf = nodes => nodes.map(node => node.name?.value ?? '').join('');
  const roots = nodes.filter(node => !childIds.has(node.nodeId));
  const pending = [...roots].reverse().map(node => [node, 0]);
  while (pending.length) {
    const [node, depth] = pending.pop();
    if (visited.has(node.nodeId)) continue;
    visited.add(node.nodeId);

    const role = node.role?.value ?? 'none';
    const name = node.name?.value ?? '';
    const property = key => node.properties?.findLast(entry => entry.name === key)?.value.value;
    const actionable = interactiveRoles.has(role) || property('focusable') === true;
    const identifiable = actionable || identifiableRoles.has(role);
    const canReference = identifiable && node.backendDOMNodeId !== undefined;
    const emit = !node.ignored && !structuralRoles.has(role) && (role !== 'generic' || name)
      && (role !== 'StaticText' || /\S|\n/.test(name)) && (!interactive || (actionable && canReference));

    const texts = emit && !interactive && role !== 'StaticText' ? textChildren(node) : null;
    const value = node.value?.value;
    const rawText = texts?.length ? rawTextOf(texts) : '';
    const text = normalizeText(rawText);
    const inline = !name && value == null && text && texts.every(child => children.get(node.nodeId).has(child.nodeId));
    const inlineText = inline ? rawText : '';
    if (texts?.length && (inlineText || text === normalizeText(name) || text === normalizeText(String(value ?? '')))) {
      for (const child of texts) visited.add(child.nodeId);
    }

    if (emit && ++totalNodes === lines.length + 1 && lines.length < maxNodes) {
      let line = '  '.repeat(depth) + '- ' + role + (name ? ' ' + JSON.stringify(name) : '');
      let ref;
      if (canReference) {
        ref = 'e' + (refs.size + 1);
        line += ' [ref=' + ref + ']';
      }
      for (const state of ['focused', 'checked', 'disabled', 'expanded', 'selected', 'pressed']) {
        const flag = property(state);
        if (flag === true || flag === 'true') line += ' [' + state + ']';
        else if (flag === 'mixed') line += ' [' + state + '=mixed]';
      }
      if (value != null) line += ' value=' + JSON.stringify(String(value));
      if (inlineText) line += ': ' + JSON.stringify(inlineText);
      const size = line.length + (lines.length ? 1 : 0);
      if (chars + size <= maxChars) {
        if (ref) refs.set(ref, {
          ref, backendDOMNodeId: node.backendDOMNodeId, role, name,
          ...(node.sessionId !== undefined && { sessionId: node.sessionId }),
        });
        lines.push(line);
        lineRefs.push(ref);
        chars += size;
      }
    }

    const descendants = [...children.get(node.nodeId)].reverse();
    for (const id of descendants) {
      if (byId.has(id)) pending.push([byId.get(id), depth + (!interactive && emit ? 1 : 0)]);
    }
  }
  const truncated = lines.length < totalNodes;
  if (truncated) {
    for (;;) {
      const marker = '... (truncated: ' + (totalNodes - lines.length) + ' more nodes)';
      if (!lines.length || chars + 1 + marker.length <= maxChars) {
        lines.push(marker.length <= maxChars ? marker : '…');
        break;
      }
      chars -= lines.pop().length + (lines.length ? 1 : 0);
      refs.delete(lineRefs.pop());
    }
  }
  return { text: lines.join('\n'), lines, refs, truncated, totalNodes };
}

function normalizeText(text) {
  return text.replace(/\s+/g, ' ').trim();
}

export function diffSnapshots(previousLines, currentLines) {
  let start = 0;
  let beforeEnd = previousLines.length;
  let afterEnd = currentLines.length;
  while (start < beforeEnd && start < afterEnd && previousLines[start] === currentLines[start]) start++;
  if (start === beforeEnd && start === afterEnd) {
    return { changed: false, text: '(no changes)', added: 0, removed: 0 };
  }
  while (beforeEnd > start && afterEnd > start && previousLines[beforeEnd - 1] === currentLines[afterEnd - 1]) {
    beforeEnd--;
    afterEnd--;
  }

  const before = previousLines.slice(start, beforeEnd);
  const after = currentLines.slice(start, afterEnd);
  const width = after.length + 1;
  const size = (before.length + 1) * width;
  const lcs = before.length && after.length && size <= 4_000_000 ? new Uint32Array(size) : null;
  if (lcs) {
    for (let i = before.length - 1; i >= 0; i--) {
      for (let j = after.length - 1; j >= 0; j--) {
        const at = i * width + j;
        lcs[at] = before[i] === after[j]
          ? 1 + lcs[at + width + 1] : Math.max(lcs[at + width], lcs[at + 1]);
      }
    }
  }

  const lines = [];
  let removed = 0;
  let added = 0;
  let pendingSeparator = false;
  for (let i = 0, j = 0; i < before.length || j < after.length;) {
    if (i < before.length && j < after.length && before[i] === after[j]) {
      i++;
      j++;
      pendingSeparator = true;
      continue;
    }
    if (pendingSeparator && lines.length) lines.push('...');
    pendingSeparator = false;
    const at = i * width + j;
    if (i < before.length && (j === after.length || !lcs || lcs[at + width] >= lcs[at + 1])) {
      lines.push('- ' + before[i++]);
      removed++;
    } else {
      lines.push('+ ' + after[j++]);
      added++;
    }
  }
  return { changed: true, text: lines.join('\n'), added, removed };
}

export function parseRef(target) {
  return typeof target === 'string' ? /^@?(e\d+)$/.exec(target)?.[1] ?? null : null;
}
