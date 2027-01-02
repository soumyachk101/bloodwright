// Follows Playwright 1.66.1 (https://github.com/microsoft/playwright).
// Copyright (c) Microsoft Corporation. Licensed under the Apache License, Version 2.0.

// Runs in the page. It reports what one element has, and the caller compares.
export function readElement(element, { expression, name, pseudo, useInnerText, checked, indeterminate, template, snapshotFile }, { roles, visible, textOf }) {
  const oneLine = text => text.replace(/\n/g, '↵').replace(/\t/g, '⇆');
  const trim = (text, length) => text.length > length ? text.slice(0, length - 1) + '…' : text;
  function preview(node) {
    const tag = node.nodeName.toLowerCase();
    const booleans = ['checked', 'selected', 'disabled', 'readonly', 'multiple'];
    const attributes = trim([...node.attributes].filter(item => item.name !== 'style')
      .map(item => !item.value && booleans.includes(item.name) ? ' ' + item.name : ` ${item.name}="${item.value}"`)
      .sort((a, b) => a.length - b.length).join(''), 500);
    if (/^(AREA|BASE|BR|COL|COMMAND|EMBED|HR|IMG|INPUT|KEYGEN|LINK|MENUITEM|META|PARAM|SOURCE|TRACK|WBR)$/.test(node.nodeName)) {
      return oneLine(`<${tag}${attributes}/>`);
    }
    const onlyText = node.childNodes.length <= 5 && [...node.childNodes].every(child => child.nodeType === Node.TEXT_NODE);
    return oneLine(`<${tag}${attributes}>${trim(onlyText ? node.textContent : '…', 50)}</${tag}>`);
  }
  if (Array.isArray(element)) return { count: element.length, previews: element.slice(0, 10).map(preview) };
  const result = received => ({ count: 1, preview: preview(element), received });
  const state = (matches, received) => ({ ...result(received), matches });
  if (expression === 'aria') {
    const { matches, received } = roles.matchesExpectAriaTemplate(element, template);
    return { ...state(matches.length > 0, received.raw), ...(snapshotFile ? { snapshot: received.regex } : {}) };
  }
  function control() {
    let node = element;
    if (!node.matches('input, textarea, select') && !node.isContentEditable) {
      node = node.closest('button, [role=button], [role=checkbox], [role=radio]') || node;
    }
    if (!node.matches('a, input, textarea, button, select, option, optgroup, [role=link], [role=button], [role=checkbox], [role=radio]')
        && !node.isContentEditable) node = node.closest('label')?.control || node;
    return node;
  }
  const doc = element.ownerDocument;
  switch (expression) {
    case 'preview': return result();
    case 'title': return result(doc.title);
    case 'url': return result(doc.location.href);
    case 'attached': return state(true, 'attached');
    case 'visible': return state(visible(element), visible(element) ? 'visible' : 'hidden');
    case 'disabled': {
      const disabled = roles.getAriaDisabled(control());
      return state(disabled, disabled ? 'disabled' : 'enabled');
    }
    case 'editable': {
      const target = control();
      const disabled = roles.getAriaDisabled(target);
      const readonly = roles.getReadonly(target);
      if (readonly === 'error') {
        return { error: 'Element is not an <input>, <textarea>, <select> or [contenteditable] and does not have a role allowing [aria-readonly]' };
      }
      return state(!disabled && !readonly, disabled ? 'disabled' : readonly ? 'readOnly' : 'editable');
    }
    case 'checked': {
      if (indeterminate && checked !== undefined) return { error: "Can't assert indeterminate and checked at the same time" };
      const received = (indeterminate ? roles.getCheckedAllowMixed : roles.getCheckedWithoutMixed)(control());
      if (received === 'error') return { error: 'Not a checkbox or radio button' };
      return state(indeterminate ? received === 'mixed' : received === (checked !== false),
        received === 'mixed' ? 'mixed' : received ? 'checked' : 'unchecked');
    }
    case 'empty': {
      const empty = !(element.matches('input, textarea') ? element.value : element.textContent?.trim());
      return state(empty, empty ? 'empty' : 'notEmpty');
    }
    case 'focused': {
      const focused = element.getRootNode().activeElement === element && doc.hasFocus();
      return state(focused, focused ? 'focused' : 'inactive');
    }
    case 'attribute present': {
      const present = element.hasAttribute(name);
      return state(present, present ? 'attribute present' : 'attribute not present');
    }
    case 'attribute': return result(element.getAttribute(name));
    case 'class': return result(element.classList.toString());
    case 'css': return result(doc.defaultView.getComputedStyle(element, pseudo ? '::' + pseudo : undefined).getPropertyValue(name));
    case 'id': return result(element.id);
    case 'text': {
      const text = useInnerText ? element.innerText : textOf(element);
      return text === undefined ? { error: 'Unknown expect matcher: to.have.text' } : result(text);
    }
    case 'accessible name': return result(roles.getElementAccessibleNameText(element, false));
    case 'accessible description': return result(roles.getElementAccessibleDescription(element, false).text);
    case 'accessible error message': return result(roles.getElementAccessibleErrorMessage(element));
    case 'role': return result(roles.getAriaRole(element) || '');
    case 'value': {
      const target = control();
      return target.matches('input, textarea, select') ? result(target.value) : { error: 'Not an input element' };
    }
    case 'values': {
      const target = control();
      if (!target.matches('select') || !target.multiple) return { error: 'Not a select element with a multiple attribute' };
      return result([...target.selectedOptions].map(option => option.value));
    }
  }
}

/** The parts of the role rules that plain HTML controls need. The full rules are slow to install in a page. */
export function plainRoles(needsRoles) {
  const checkedInput = node => {
    if (!node.matches('input[type=checkbox i], input[type=radio i]')) throw needsRoles;
    return node.checked;
  };
  return {
    getCheckedWithoutMixed: checkedInput,
    getCheckedAllowMixed: node => node.matches('input') && node.indeterminate ? 'mixed' : checkedInput(node),
    getReadonly(node) {
      if (!node.matches('input, textarea, select')) throw needsRoles;
      return node.hasAttribute('readonly');
    },
    getAriaDisabled(node) {
      for (let item = node; item; item = item.parentElement ?? item.getRootNode().host) {
        if (item.hasAttribute('aria-disabled')) throw needsRoles;
      }
      if (!node.matches('button, input, select, textarea, option, optgroup')) return false;
      if (node.hasAttribute('disabled') || node.matches('optgroup[disabled] option')) return true;
      const fieldset = node.closest('fieldset[disabled]');
      return Boolean(fieldset && !fieldset.querySelector(':scope > legend')?.contains(node));
    },
  };
}
