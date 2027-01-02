// Builds the accessibility nodes of a plain HTML page from `DOMSnapshot.captureSnapshot`, which is
// several times cheaper than `Accessibility.getFullAXTree` on large pages. Anything whose
// accessibility mapping is not listed here returns null, so the caller asks Chrome instead.

const styles = [
  'display', 'visibility', 'text-transform', 'white-space-collapse', '-webkit-text-security',
  'content-visibility', 'interactivity', 'overflow-y', 'reading-flow',
];
const skipped = new Set(['HEAD', 'SCRIPT', 'STYLE', 'TEMPLATE', 'NOSCRIPT', 'TITLE', 'META', 'LINK']);
const block = ['block', 'flex', 'grid'];
const displays = {
  HTML: block, BODY: block, DIV: block, SECTION: block, ARTICLE: block, MAIN: block, NAV: block,
  HEADER: block, FOOTER: block, FORM: block, P: block,
  H1: block, H2: block, H3: block, H4: block, H5: block, H6: block,
  SPAN: ['inline', 'block'], B: ['inline', 'block'], I: ['inline', 'block'], SMALL: ['inline', 'block'],
  STRONG: ['inline'], EM: ['inline'], CODE: ['inline'], A: ['inline'],
  LABEL: ['inline', 'block'], BUTTON: ['inline-block', 'block'],
  INPUT: ['inline-block', 'block'], TEXTAREA: ['inline-block', 'block'], BR: null,
  TABLE: ['table'], CAPTION: ['table-caption'], THEAD: ['table-header-group'],
  TBODY: ['table-row-group'], TFOOT: ['table-footer-group'], TR: ['table-row'],
  TH: ['table-cell'], TD: ['table-cell'],
};
const roles = {
  P: 'paragraph', H1: 'heading', H2: 'heading', H3: 'heading', H4: 'heading', H5: 'heading', H6: 'heading',
  STRONG: 'strong', EM: 'emphasis', CODE: 'code', MAIN: 'main', ARTICLE: 'article', NAV: 'navigation',
  HEADER: 'banner', FOOTER: 'contentinfo', FORM: 'form', A: 'link', BUTTON: 'button', TEXTAREA: 'textbox',
  TABLE: 'table', CAPTION: 'caption', THEAD: 'rowgroup', TFOOT: 'rowgroup', TR: 'row', TD: 'cell', BR: 'LineBreak',
};
const inputRoles = {
  text: 'textbox', email: 'textbox', tel: 'textbox', url: 'textbox', search: 'searchbox',
  checkbox: 'checkbox', radio: 'radio', submit: 'button', button: 'button',
};
const phrasing = new Set(['SPAN', 'B', 'I', 'SMALL']);
const inlineContent = new Set([...phrasing, 'STRONG', 'EM', 'CODE', 'A']);
const tableParents = {
  CAPTION: ['TABLE'], THEAD: ['TABLE'], TBODY: ['TABLE'], TFOOT: ['TABLE'],
  TR: ['THEAD', 'TBODY', 'TFOOT'], TH: ['TR'], TD: ['TR'],
};
const attributes = {
  A: ['href', 'rel', 'target', 'aria-label'],
  BUTTON: ['type', 'name', 'value', 'disabled', 'aria-label', 'aria-pressed'],
  INPUT: ['type', 'name', 'value', 'placeholder', 'checked', 'disabled', 'required', 'readonly', 'autocomplete', 'autofocus', 'aria-label'],
  TEXTAREA: ['name', 'placeholder', 'disabled', 'required', 'readonly', 'rows', 'cols', 'autocomplete', 'autofocus', 'aria-label'],
  FORM: ['action', 'method', 'novalidate', 'name', 'autocomplete'],
  HTML: ['lang', 'dir'], BODY: ['lang', 'dir'], LABEL: ['for'], NAV: ['aria-label'], P: ['role'], DIV: ['role'],
};
const anyAttribute = /^(id|class|style|hidden|data-.*)$/;

// Spaces that CSS collapses, which leaves no-break spaces alone.
const collapse = text => text.replace(/[ \t\n\r]+/g, ' ');
const trim = text => collapse(text).replace(/^ | $/g, '');

export async function plainHtmlNodes(cdp) {
  const [snapshot, focus, page] = await Promise.all([
    cdp.send('DOMSnapshot.captureSnapshot', { computedStyles: styles }),
    // Neither an indeterminate checkbox nor design mode shows up in a DOM snapshot.
    cdp.send('Runtime.evaluate', {
      expression: `document.designMode === 'on' || document.querySelector('input[type=checkbox]:indeterminate') ? 0
        : document.activeElement === document.body ? null : document.activeElement`,
    }),
    cdp.send('Runtime.evaluate', { expression: 'document.hasFocus()' }),
  ]).catch(() => []);
  const result = focus?.result;
  if (!result || result.type !== 'object') return null;
  let focused;
  if (result.objectId) {
    try {
      ({ node: { backendNodeId: focused } } = await cdp.send('DOM.describeNode', { objectId: result.objectId }));
      await cdp.send('Runtime.releaseObject', { objectId: result.objectId });
    } catch {
      return null;
    }
  }
  return convert(snapshot, focused, page.result.value);
}

function convert({ documents, strings }, focused, pageFocused) {
  if (documents?.length !== 1) return null;
  const [{ nodes, layout, textBoxes, title }] = documents;
  if (nodes.shadowRootType?.index.length || nodes.pseudoType?.index.length) return null;
  const text = index => strings[index] ?? '';
  const rare = data => new Map(data?.index.map((node, i) => [node, text(data.value[i])]));
  const inputValues = rare(nodes.inputValue);
  const textValues = rare(nodes.textValue);
  const checked = new Set(nodes.inputChecked?.index);
  const clickable = new Set(nodes.isClickable?.index);
  const layoutOf = new Map(layout.nodeIndex.map((node, i) => [node, i]));
  const boxes = new Map();
  textBoxes.layoutIndex.forEach((index, i) => {
    const end = textBoxes.start[i] + textBoxes.length[i];
    const box = boxes.get(index);
    if (box) box.end = end;
    else boxes.set(index, { start: textBoxes.start[i], end });
  });

  const elements = [];
  const byDomId = new Map();
  for (let i = 0; i < nodes.parentIndex.length; i++) {
    const parent = elements[nodes.parentIndex[i]];
    const type = nodes.nodeType[i];
    const node = { index: i, type, parent, children: [], tag: text(nodes.nodeName[i]), layout: layoutOf.get(i), attributes: {} };
    elements.push(node);
    parent?.children.push(node);
    node.skipped = parent?.skipped || (type === 1 && skipped.has(node.tag));
    node.hidden = node.skipped || parent?.hidden || (node.layout === undefined && type === 1);
    // Layout below an element without any means `display: contents`, or a rendered `head`.
    if (node.hidden && node.layout !== undefined) return null;
    if (type === 1) {
      const pairs = nodes.attributes[i];
      for (let at = 0; at < pairs.length; at += 2) node.attributes[text(pairs[at])] = text(pairs[at + 1]);
      if (node.attributes.id && !byDomId.has(node.attributes.id)) byDomId.set(node.attributes.id, node);
    }
    if (node.hidden || type !== 1) continue;
    if (!Object.hasOwn(displays, node.tag)) return null;
    const style = Object.fromEntries(styles.map((name, at) => [name, text(layout.styles[node.layout][at])]));
    node.display = style.display;
    if (displays[node.tag] && !displays[node.tag].includes(style.display)) return null;
    if (style.visibility !== 'visible' || !['visible', ''].includes(style['content-visibility'])
        || !['auto', ''].includes(style.interactivity)) return null;
    // Reading flow reorders the accessibility tree.
    if (!['normal', ''].includes(style['reading-flow'])) return null;
    // A scroll container can become focusable.
    if (/auto|scroll/.test(style['overflow-y']) && !['HTML', 'BODY', 'DIV', 'SECTION', 'TEXTAREA'].includes(node.tag)) return null;
    if (tableParents[node.tag] && !tableParents[node.tag].includes(parent.tag)) return null;
    // Quirks mode lets a table stay inside a paragraph, which Chrome then reports differently.
    if (node.tag === 'TABLE' && parent.tag === 'P') return null;
    for (const [name, value] of Object.entries(node.attributes)) {
      if (!anyAttribute.test(name) && !attributes[node.tag]?.includes(name)) return null;
      if (name === 'aria-label' && (!value || value !== trim(value))) return null;
      if (name === 'aria-pressed' && !['true', 'false', 'mixed'].includes(value)) return null;
      if (name === 'role' && !['status', 'alert'].includes(value)) return null;
    }
  }
  if (elements[0]?.type !== 9) return null;

  // Whether no inline content precedes (step -1) or follows (step 1) a node on its line's block.
  const atEdge = (node, step) => {
    for (let current = node; current.parent; current = current.parent) {
      const siblings = current.parent.children;
      for (let at = siblings.indexOf(current) + step; at >= 0 && at < siblings.length; at += step) {
        const sibling = siblings[at];
        if (sibling.type === 8 || sibling.layout === undefined) continue;
        if (sibling.type === 1) return sibling.tag === 'BR' || !/^(?:$|inline|contents)/.test(sibling.display);
        if (boxes.has(sibling.layout)) return false;
      }
      if (!/^(?:inline|contents)$/.test(current.parent.display)) return true;
    }
    return true;
  };
  const followsSpace = node => {
    const siblings = node.parent.children;
    let previous = siblings[siblings.indexOf(node) - 1];
    while (!previous && node.parent.display === 'inline') {
      node = node.parent;
      previous = node.parent.children[node.parent.children.indexOf(node) - 1];
    }
    while (previous?.type === 1 && previous.display === 'inline') previous = previous.children.at(-1);
    return previous?.type === 3 && previous.layout !== undefined && boxes.has(previous.layout)
      && /[ \t\n\r]$/.test(text(layout.text[previous.layout]));
  };

  // The text a node renders, or null when it is styled in a way that changes it.
  const rendered = node => {
    if (node.layout === undefined) return '';
    const style = layout.styles[node.layout].map(text);
    if (style[1] !== 'visible' || style[2] !== 'none' || style[3] !== 'collapse' || style[4] !== 'none') return null;
    const box = boxes.get(node.layout);
    const source = text(layout.text[node.layout]);
    // Non-breaking and other Unicode spaces are trimmed by Chrome's own rules.
    if (/[^\S \t\n\r]/.test(source)) return null;
    // Spaces that were not laid out are dropped at the edges of a block or after another space.
    // Anywhere else they may sit at a soft wrap, where Chrome keeps them.
    const leading = /^[ \t\n\r]/.test(source), trailing = /[ \t\n\r]$/.test(source);
    const collapsedBefore = () => atEdge(node, -1) || followsSpace(node);
    if (!box) return !(leading || trailing) || collapsedBefore() || atEdge(node, 1) ? '' : null;
    let value = collapse(source);
    if (value === ' ') return value;
    if (leading && box.start >= source.search(/[^ \t\n\r]/)) {
      if (!collapsedBefore()) return null;
      value = value.slice(1);
    }
    if (trailing && box.end <= source.replace(/[ \t\n\r]+$/, '').length) {
      if (!atEdge(node, 1)) return null;
      value = value.slice(0, -1);
    }
    return value;
  };

  // Name from content, limited to descendants whose contribution is known.
  const content = (node, control) => {
    let value = '';
    for (const child of node.children) {
      if (child.hidden || child.type === 8) continue;
      // Chrome separates the text on either side of a labelled control.
      if (child === control) {
        value += ' ';
        continue;
      }
      let part;
      if (child.type === 3) part = rendered(child);
      else if (child.tag === 'BUTTON' && !control) {
        part = child.attributes['aria-label'] === undefined ? content(child) : null;
        if (part !== null) part = '\0' + part + '\0';
      } else if (inlineContent.has(child.tag) && child.display === 'inline' && child.attributes['aria-label'] === undefined) {
        part = content(child, control);
      } else return null;
      if (part === null) return null;
      value += part;
    }
    return value;
  };

  // Chrome does not trim every space at the ends of a name, so those are left to it.
  const nameFromContent = node => {
    const value = content(node);
    if (value === null || (value.trim() && /^ | $/.test(value))) return null;
    return trim(value.replaceAll('\0', ' '));
  };

  const labels = new Map();
  for (const label of elements) {
    if (label.tag !== 'LABEL' || label.type !== 1 || label.hidden) continue;
    let control = byDomId.get(label.attributes.for);
    if (label.attributes.for === undefined) {
      const pending = [...label.children];
      while (pending.length && !control) {
        const child = pending.shift();
        if (['INPUT', 'TEXTAREA', 'BUTTON'].includes(child.tag)) control = child;
        else pending.unshift(...child.children);
      }
    }
    if (!control || control.hidden || labels.has(control) || !['INPUT', 'TEXTAREA'].includes(control.tag)) return null;
    const type = control.attributes.type?.toLowerCase();
    // Chrome leaves out some checkbox and radio labels, depending on things a snapshot does not show.
    if (['submit', 'button', 'checkbox', 'radio'].includes(type)) return null;
    const name = content(label, control);
    if (name === null || !trim(name.replaceAll('\0', ' '))) return null;
    labels.set(control, trim(name.replaceAll('\0', ' ')));
  }
  // A control whose only label is not rendered still takes its name from it.
  if (elements.some(node => node.tag === 'LABEL' && node.hidden && !node.skipped
      && elements.some(control => !control.hidden && (control === byDomId.get(node.attributes.for))))) return null;

  const hasText = node => !node.hidden && (node.type === 3 ? Boolean(rendered(node)?.trim())
    : ['INPUT', 'TEXTAREA'].includes(node.tag) || node.children.some(hasText));

  const hasBlock = node => node.children.some(child => !child.hidden && child.type === 1
    && ((child.tag !== 'BR' && !/^(?:inline|inline-block|contents)$/.test(child.display)) || hasBlock(child)));

  const output = [];
  const emit = (node, role, extra = {}) => {
    const id = String(node.index);
    let parent = node.parent;
    while (parent && parent.id === undefined) parent = parent.parent;
    node.id = id;
    output.push({
      nodeId: id, parentId: parent?.id, role: { value: role }, backendDOMNodeId: nodes.backendNodeId[node.index], ...extra,
    });
  };
  const property = (name, value) => ({ name, value: { value } });
  emit(elements[0], 'RootWebArea', {
    name: { value: text(title) }, properties: [property('focusable', true), property('focused', pageFocused)],
  });

  for (const node of elements) {
    if (node.hidden || node.index === 0) continue;
    if (node.type === 3) {
      if (node.parent.tag === 'TEXTAREA' || node.layout === undefined) continue;
      const value = rendered(node);
      if (value === null) return null;
      // Chrome drops some spaces between elements. It keeps one that separates visible content.
      if (value === ' ') {
        const siblings = node.parent.children.filter(child => child.type !== 8);
        const at = siblings.indexOf(node);
        if (![siblings[at - 1], siblings[at + 1]].every(sibling => sibling && hasText(sibling))) return null;
      }
      if (value) emit(node, 'StaticText', { name: { value } });
      continue;
    }
    if (node.type !== 1) continue;
    const { tag, attributes: attribute, parent } = node;
    // Chrome keeps a node for an otherwise meaningless element with an id or a mouse listener.
    const kept = attribute.id !== undefined || clickable.has(node.index);
    if (phrasing.has(tag) && node.display === 'inline' && !kept) continue;
    const inputType = attribute.type?.toLowerCase() ?? 'text';
    let role = attribute.role ?? roles[tag] ?? 'none';
    let name = attribute['aria-label'] ?? '';
    let value;
    if (tag === 'TBODY' && kept) role = 'rowgroup';
    if (tag === 'INPUT') {
      if (!Object.hasOwn(inputRoles, inputType)) return null;
      role = inputRoles[inputType];
      if (role === 'button') {
        if (attribute.value === '') return null;
        name ||= attribute.value ?? (inputType === 'submit' ? 'Submit' : '');
      } else {
        if (role === 'textbox' || role === 'searchbox') {
          name ||= labels.get(node) ?? trim(attribute.placeholder ?? '');
          value = inputValues.get(node.index);
        }
      }
    } else if (tag === 'TEXTAREA') {
      name ||= labels.get(node) ?? trim(attribute.placeholder ?? '');
      value = textValues.get(node.index);
      // Chrome also lists the lines of a multi-line value.
      if (value?.includes('\n')) return null;
    } else if (tag === 'LABEL') {
      role = 'LabelText';
    } else if (tag === 'BR') {
      name = '\n';
    } else if (tag === 'A' && attribute.href === undefined) {
      return null;
    } else if ((tag === 'HEADER' || tag === 'FOOTER') && parent.tag !== 'BODY') {
      return null;
    } else if (tag === 'TH') {
      // Outside the head, Chrome calls a header a row header when its row holds data.
      const cells = parent.children.filter(cell => cell.tag === 'TD' && !cell.hidden);
      const data = parent.parent.tag !== 'THEAD' && cells.length > 0;
      if (data && !cells.some(hasText)) return null;
      role = data ? 'rowheader' : 'columnheader';
    } else if (tag === 'TABLE') {
      // Without header cells Chrome may treat a table as layout.
      // Chrome reorders sections and captions that are written out of order.
      const order = node.children.filter(child => child.type === 1).map(child => ['CAPTION', 'THEAD', 'TBODY', 'TFOOT'].indexOf(child.tag));
      if (order.some((rank, at) => rank < order[at - 1])) return null;
      const head = node.children.find(child => child.tag === 'THEAD' && !child.hidden);
      if (!head?.children.some(row => !row.hidden && row.children.some(cell => cell.tag === 'TH' && !cell.hidden))) return null;
      for (let ancestor = parent; ancestor; ancestor = ancestor.parent) if (ancestor.tag === 'TABLE') return null;
      const caption = node.children.find(child => child.tag === 'CAPTION' && !child.hidden);
      if (caption) name = nameFromContent(caption);
      // Chrome leaves out an empty caption.
      if (name === null || (caption && !name)) return null;
    }
    if (['heading', 'link', 'button', 'cell', 'rowheader', 'columnheader'].includes(role) && !name && tag !== 'INPUT') {
      name = nameFromContent(node);
      if (name === null) return null;
    }
    // Chrome leaves out some paragraphs that are empty or hold block content.
    if (role === 'paragraph' && (!hasText(node) || hasBlock(node))) return null;
    const properties = [];
    if (node.index !== 0 && nodes.backendNodeId[node.index] === focused) properties.push(property('focused', true));
    if (checked.has(node.index) && (role === 'checkbox' || role === 'radio')) properties.push(property('checked', true));
    if (attribute.disabled !== undefined) properties.push(property('disabled', true));
    if (attribute['aria-pressed'] !== undefined) {
      properties.push(property('pressed', attribute['aria-pressed'] === 'false' ? false : attribute['aria-pressed']));
    }
    emit(node, role, { name: { value: name }, properties, ...(value ? { value: { value } } : {}) });
  }
  return output;
}
