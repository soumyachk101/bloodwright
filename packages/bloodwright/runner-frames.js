const startsElsewhere = new Set(['frame', 'anyFrame', 'element']);
/** Whether the selectors lead into a frame or start from the element of a handle, rather than from the page's document. */
export const hasFrameSelector = selectors => selectors.some(({ kind }) => startsElsewhere.has(kind));

export function isTransientFrameError(error) {
  return /Could not find object with given id|Cannot find context with|Execution context was destroyed|No frame for given id|Frame with the given id|Ref frame is no longer attached|Session with given id not found|Target closed/i.test(error?.message ?? '');
}

// Operations that answer with one item for each element.
const listOperations = new Set(['texts', 'expect-all']);
const manyElements = new Set([...listOperations, 'count', 'elements']);
const anyHost = [{ kind: 'css', query: 'iframe,frame' }];

/** What a handle gives once a navigation has replaced the document of its element. */
function staleElement(operation, { selectors, readKey }) {
  if (operation === 'state' && selectors.length === 1) return { count: 1, visible: false };
  if (readKey === 'box') return { count: 1, box: null };
  throw new Error('Element is not attached to the DOM');
}

function emptyResult(operation, returnByValue) {
  if (!returnByValue) return { value: 0 };
  if (operation === 'count') return 0;
  if (listOperations.has(operation)) return [];
  if (operation === 'state') return { count: 0, visible: false };
  return { count: 0 };
}

async function emptyElementsObject(page) {
  const { result } = await page.send('Runtime.evaluate', { expression: '[]', returnByValue: false });
  return { ...result, sessionId: undefined };
}

const frameHostMetaFn = `function (parentFrame) {
  const skipped = el => !Element.prototype.checkVisibility.call(el);
  const visibleRect = el => {
    const style = el.ownerDocument.defaultView.getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return style.visibility === 'visible' && rect.width > 0 && rect.height > 0 && !skipped(el);
  };
  const baseX = parentFrame ? parentFrame.offsetX : 0;
  const baseY = parentFrame ? parentFrame.offsetY : 0;
  const baseVisible = parentFrame ? parentFrame.visible : true;
  const baseInBox = parentFrame ? parentFrame.inBox : true;
  return this.map(el => {
    if (el.tagName !== 'IFRAME' && el.tagName !== 'FRAME') return el.localName;
    const style = el.ownerDocument.defaultView.getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return {
      offsetX: baseX + rect.left + el.clientLeft + (parseFloat(style.paddingLeft) || 0),
      offsetY: baseY + rect.top + el.clientTop + (parseFloat(style.paddingTop) || 0),
      visible: baseVisible && visibleRect(el),
      inBox: baseInBox && el.getClientRects().length > 0 && style.visibility === 'visible',
    };
  });
}`;

const scrollAncestorIfOffscreenFn = `function (scroll) {
  const view = this.ownerDocument.defaultView;
  let rect = this.getBoundingClientRect();
  if (scroll !== 'none'
      && (rect.bottom <= 0 || rect.top >= view.innerHeight || rect.right <= 0 || rect.left >= view.innerWidth)) {
    this.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    rect = this.getBoundingClientRect();
  }
  const style = view.getComputedStyle(this);
  return {
    offsetX: rect.left + this.clientLeft + (parseFloat(style.paddingLeft) || 0),
    offsetY: rect.top + this.clientTop + (parseFloat(style.paddingTop) || 0),
  };
}`;

const hitTestAncestorFn = `function (x, y, force, scroll) {
  const doc = this.ownerDocument;
  const view = doc.defaultView;
  const measure = () => {
    const rect = this.getBoundingClientRect();
    const style = view.getComputedStyle(this);
    const ox = rect.left + this.clientLeft + (parseFloat(style.paddingLeft) || 0);
    const oy = rect.top + this.clientTop + (parseFloat(style.paddingTop) || 0);
    return { px: x + ox, py: y + oy };
  };
  let { px, py } = measure();
  if (scroll !== 'none' && (px < 0 || py < 0 || px >= view.innerWidth || py >= view.innerHeight)) {
    this.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    ({ px, py } = measure());
    if (px < 0 || py < 0 || px >= view.innerWidth || py >= view.innerHeight) {
      view.scrollBy(px - view.innerWidth / 2, py - view.innerHeight / 2);
      ({ px, py } = measure());
    }
  }
  if (px < 0 || py < 0 || px >= view.innerWidth || py >= view.innerHeight) {
    if (force) throw new Error('Element is outside of the viewport');
    return { blocked: 'element outside the viewport' };
  }
  if (force) return { x: px, y: py };
  const isShadowRoot = node => node.nodeType === Node.DOCUMENT_FRAGMENT_NODE && node.host;
  const elementAtPoint = (target, px, py) => {
    const roots = [];
    for (let root = target.getRootNode(); isShadowRoot(root); root = root.host.getRootNode()) roots.unshift(root);
    let hit = doc.elementFromPoint(px, py);
    for (const root of roots) {
      if (hit !== root.host) break;
      hit = root.elementsFromPoint(px, py)[0];
    }
    return hit;
  };
  const hit = elementAtPoint(this, px, py);
  if (hit !== this) {
    const target = hit ? '<' + hit.localName + '>' : 'no element';
    return { blocked: 'element covered by ' + target + ' at (' + px + ', ' + py + ')' };
  }
  return { x: px, y: py };
}`;

function splitFrameSegments(selectors) {
  const segments = [];
  let current = [];
  for (const selector of selectors) {
    if (selector.kind === 'frame') {
      segments.push(Object.assign(current, { frameId: selector.id }));
      current = [];
    } else {
      current.push(selector);
    }
  }
  segments.push(current);
  return segments;
}

export async function inspectAcrossFrames(page, args, { returnByValue = true, userGesture = true, mainWorld = false }, helpers) {
  const { source, decode, thrown, needsEngines, installEngines } = helpers;
  const toRelease = [];

  async function resolveContextId(frameCtx, wantMainWorld) {
    if (frameCtx.isSessionMainFrame) return undefined;
    if (wantMainWorld) {
      const mainCtx = await page.getFrameDefaultContextId(frameCtx.sessionId, frameCtx.frameId);
      if (mainCtx !== undefined) return mainCtx;
    }
    const { executionContextId } = await page.sendTo(frameCtx.sessionId, 'Page.createIsolatedWorld', {
      frameId: frameCtx.frameId, worldName: page.isoWorld,
    });
    return executionContextId;
  }

  async function evalInspect(frameCtx, frameArgs, { byValue = returnByValue, gesture = userGesture } = {}) {
    let frameMeta = frameCtx.frame;
    if (byValue && frameCtx.ancestors.length
        && (frameArgs.operation === 'click' || frameArgs.operation === 'hover' || frameArgs.operation === 'check')) {
      let offsetX = 0, offsetY = 0;
      for (const ancestor of frameCtx.ancestors) {
        const res = await page.sendTo(ancestor.sessionId, 'Runtime.callFunctionOn', {
          objectId: ancestor.objectId,
          functionDeclaration: scrollAncestorIfOffscreenFn,
          arguments: [{ value: frameArgs.scroll }],
          returnByValue: true,
        });
        if (res.exceptionDetails) throw thrown(res.exceptionDetails);
        const step = decode(res.result);
        offsetX += step.offsetX;
        offsetY += step.offsetY;
      }
      if (frameMeta) frameMeta = { ...frameMeta, offsetX, offsetY };
    }
    const payload = { ...frameArgs, engineCount: args.engineCount, ...(frameMeta && { frame: frameMeta }),
      ...(frameArgs.operation === 'aria-snapshot' && {
        value: { ...frameArgs.value, refPrefix: page.ariaRefPrefix(frameCtx.frameId), frameId: frameCtx.frameId },
      }),
    };
    const [root] = payload.selectors;
    const element = root?.kind === 'element' ? root : undefined;
    const contextId = element ? undefined : await resolveContextId(frameCtx, mainWorld || !byValue);
    const call = prepare => {
      const options = { awaitPromise: true, returnByValue: byValue, userGesture: gesture };
      const body = '{ const inspect = ' + source.script + ';' + prepare + 'return inspect(' + JSON.stringify(payload) + ', this); }';
      return element
        ? page.sendTo(element.sessionId, 'Runtime.callFunctionOn', { ...options, objectId: element.objectId, functionDeclaration: 'function () ' + body })
        : page.sendTo(frameCtx.sessionId, 'Runtime.evaluate', { ...options, expression: '(() => ' + body + ')()', ...(contextId !== undefined && { contextId }) });
    };
    let response;
    try { response = await call(''); }
    catch (error) {
      if (!element || !isTransientFrameError(error)) throw error;
      return staleElement(frameArgs.operation, frameArgs);
    }
    if (response.result.value === needsEngines) response = await call('(' + installEngines() + ').call(inspect);');
    if (response.exceptionDetails) throw thrown(response.exceptionDetails);
    if (!byValue) return { ...response.result, sessionId: frameCtx.sessionId, frameId: frameCtx.frameId };
    const value = decode(response.result);
    if (value && typeof value === 'object' && value.point && frameCtx.ancestors.length) {
      let { x, y } = value.point;
      for (let i = frameCtx.ancestors.length - 1; i >= 0; i--) {
        const ancestor = frameCtx.ancestors[i];
        const hitRes = await page.sendTo(ancestor.sessionId, 'Runtime.callFunctionOn', {
          objectId: ancestor.objectId,
          functionDeclaration: hitTestAncestorFn,
          arguments: [{ value: x }, { value: y }, { value: frameArgs.force }, { value: frameArgs.scroll }],
          returnByValue: true,
        });
        if (hitRes.exceptionDetails) throw thrown(hitRes.exceptionDetails);
        const step = decode(hitRes.result);
        if (step.blocked) return { count: 1, reason: step.blocked };
        x = step.x;
        y = step.y;
      }
      return { ...value, point: { x, y } };
    }
    return value;
  }

  /** An array in the page that holds only the element of a known frame, as the 'elements' operation returns it. */
  async function frameOwner({ sessionId }, frameId) {
    const { backendNodeId } = await page.sendTo(sessionId, 'DOM.getFrameOwner', { frameId });
    const { object } = await page.sendTo(sessionId, 'DOM.resolveNode', { backendNodeId });
    try {
      const { result } = await page.sendTo(sessionId, 'Runtime.callFunctionOn', {
        objectId: object.objectId, functionDeclaration: 'function () { return [this]; }',
      });
      return result;
    } finally { void page.release(object.objectId, sessionId); }
  }

  /** The frames of the elements that the selectors match. */
  async function stepIntoFrames(parentCtx, prefixSelectors, oopifs) {
    let arrayRes;
    try {
      arrayRes = prefixSelectors.frameId ? await frameOwner(parentCtx, prefixSelectors.frameId) : await evalInspect(parentCtx, { selectors: prefixSelectors, operation: 'elements' }, {
        byValue: false, gesture: false,
      });
    } catch (error) {
      if (isTransientFrameError(error)) return [];
      throw error;
    }
    if (!arrayRes?.objectId) return [];
    const arrayObjectId = arrayRes.objectId;
    try {
      const metaRes = await page.sendTo(parentCtx.sessionId, 'Runtime.callFunctionOn', {
        objectId: arrayObjectId,
        functionDeclaration: frameHostMetaFn,
        arguments: [{ value: parentCtx.frame ?? null }],
        returnByValue: true,
      });
      if (metaRes.exceptionDetails) throw thrown(metaRes.exceptionDetails);
      const metas = decode(metaRes.result);
      if (!metas.length) return [];
      if (metas.length > 1 && !prefixSelectors.includes(anyHost[0]) && !manyElements.has(args.operation)) {
        throw new Error('strict mode violation: frame locator resolved to ' + metas.length + ' elements');
      }
      const other = metas.find(meta => typeof meta === 'string');
      if (other) throw new Error('Frame locator resolved to <' + other + '>, <iframe> was expected');

      const { result: props } = await page.sendTo(parentCtx.sessionId, 'Runtime.getProperties', {
        objectId: arrayObjectId, ownProperties: true,
      });
      const propByIndex = new Map();
      for (const prop of props ?? []) {
        if (prop.value?.objectId) propByIndex.set(prop.name, prop.value.objectId);
      }

      const children = [];
      for (let i = 0; i < metas.length; i++) {
        const meta = metas[i];
        const elObjectId = propByIndex.get(String(i));
        if (!elObjectId) continue;
        toRelease.push([elObjectId, parentCtx.sessionId]);
        let node;
        try {
          ({ node } = await page.sendTo(parentCtx.sessionId, 'DOM.describeNode', { objectId: elObjectId }));
        } catch (error) {
          if (isTransientFrameError(error)) continue;
          throw error;
        }
        if (!node?.frameId) continue;
        const oopif = oopifs.find(o => o.frameId === node.frameId);
        children.push({
          sessionId: oopif ? oopif.sessionId : parentCtx.sessionId,
          frameId: node.frameId,
          isSessionMainFrame: Boolean(oopif),
          frame: meta,
          ancestors: [
            ...parentCtx.ancestors,
            { sessionId: parentCtx.sessionId, objectId: elObjectId },
          ],
        });
      }
      return children;
    } catch (error) {
      if (isTransientFrameError(error)) return [];
      throw error;
    } finally {
      await page.release(arrayObjectId, parentCtx.sessionId);
    }
  }

  /** Follows the first frame of each segment. */
  async function enter(frame, segments, oopifs) {
    for (const segment of segments) {
      frame = await jumpToRefFrame(frame, segment, oopifs);
      if (!frame) return;
      [frame] = await stepIntoFrames(frame, segment, oopifs);
    }
    return frame;
  }

  async function jumpToRefFrame(frame, segment, oopifs) {
    const ref = segment[0]?.part?.name === 'aria-ref' && segment[0].part.body;
    const match = ref && /^f(\d+)e\d+$/.exec(ref);
    if (!match) return frame;
    const referenced = page.ariaRefFrame(Number(match[1]));
    if (!referenced) throw new Error('Invalid frame in aria-ref selector "' + segment[0].query + '"');
    if (referenced.id === frame?.frameId) return frame;
    return enter(top, splitFrameSegments(referenced.path()).slice(0, -1), oopifs);
  }

  async function withFramesBelow(frame, oopifs, hosts = anyHost) {
    const children = await stepIntoFrames(frame, hosts, oopifs);
    return [frame, ...(await Promise.all(children.map(child => withFramesBelow(child, oopifs)))).flat()];
  }

  /** The only frame with a match, when the selector can start in any of the frames below `start`, within the element of a handle when `scope` has one. */
  async function anyFrame(start, scope, segments, tail, oopifs) {
    const found = new Map();
    for (const candidate of await withFramesBelow(start, oopifs, [...scope, ...anyHost])) {
      const [first = tail, ...rest] = segments;
      const scoped = candidate === start ? [...scope, ...first] : first;
      const frame = await enter(candidate, segments.length ? [Object.assign(scoped.slice(), { frameId: first.frameId }), ...rest] : [], oopifs);
      if (frame) found.set(frame.frameId, { frame, selectors: candidate === start && !segments.length ? scoped : tail });
    }
    const frames = [...found.values()];
    if (frames.length < 2) return frames[0];
    const counts = await Promise.all(frames.map(({ frame, selectors }) =>
      evalInspect(frame, { selectors, operation: 'count' }, { byValue: true, gesture: false })
        .catch(error => { if (isTransientFrameError(error)) return 0; throw error; })));
    const matches = frames.filter((_, index) => counts[index]);
    if (matches.length > 1) throw new Error('frameLocator() matched elements in multiple frames.');
    return matches[0];
  }

  const { selectors, operation, ...extraArgs } = args;
  const nothing = () => !returnByValue && operation === 'elements' ? emptyElementsObject(page) : emptyResult(operation, returnByValue);
  const top = { sessionId: undefined, frameId: page.sessionInfo().frameId, isSessionMainFrame: true, frame: null, ancestors: [] };
  try {
    const oopifs = await page.oopifSessions();
    const any = selectors.findIndex(({ kind }) => kind === 'anyFrame');
    const segments = splitFrameSegments(selectors.slice(any + 1));
    const tail = segments.pop();
    let frame, last = tail;
    if (any === -1) frame = await enter(top, segments, oopifs);
    else {
      const path = splitFrameSegments(selectors.slice(0, any));
      const scope = path.pop();
      const start = await enter(top, path, oopifs);
      const found = start && await anyFrame(start, scope, segments, tail, oopifs);
      if (found) ({ frame, selectors: last } = found);
    }
    if (frame) frame = await jumpToRefFrame(frame, last, oopifs);
    if (!frame) return tail[0]?.kind === 'element' ? staleElement(operation, { ...extraArgs, selectors: tail }) : nothing();
    try { return await evalInspect(frame, { ...extraArgs, selectors: last, operation }); }
    catch (error) {
      if (isTransientFrameError(error)) return nothing();
      throw error;
    }
  } finally {
    await Promise.all(toRelease.map(([objectId, sessionId]) => page.release(objectId, sessionId)));
  }
}
