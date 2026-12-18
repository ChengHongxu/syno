import assert from 'node:assert/strict';
import test from 'node:test';
import { dismissOverlayOnEscape, hasOpenOverlay, isTopOverlay, registerOverlay } from './overlayStack.ts';

function fixture(t: test.TestContext) {
  const body = { style: { overflow: 'scroll' } } as HTMLElement;
  const document = { body, activeElement: body };
  Object.defineProperty(globalThis, 'document', { configurable: true, value: document });
  t.after(() => Reflect.deleteProperty(globalThis, 'document'));

  function element(parent?: HTMLElement): HTMLElement {
    const target = {
      parentElement: parent,
      style: { setProperty() {} },
      focus() { document.activeElement = target; },
      contains(node: HTMLElement | null): boolean {
        return !!node && (node === target || target.contains(node.parentElement));
      },
    } as unknown as HTMLElement;
    return target;
  }

  const outside = element(body);
  const parent = element(body);
  const child = element(body);
  const trigger = element(parent);
  const registerParent = (locksScroll = true) => registerOverlay({ id: 'parent', content: parent, opener: outside, locksScroll });
  const registerChild = (opener = trigger, locksScroll = true) =>
    registerOverlay({ id: 'child', parentId: 'parent', content: child, opener, locksScroll });
  return { body, document, outside, parent, child, trigger, registerParent, registerChild };
}

function escapeEvent(repeat = false) {
  return Object.assign(new Event('keydown', { cancelable: true }), {
    key: 'Escape', repeat, isComposing: false, keyCode: 27,
  });
}

test('one Escape dismisses only the top even when removing it synchronously', t => {
  const { registerParent, registerChild } = fixture(t);
  const removeParent = registerParent();
  const removeChild = registerChild();
  const handled: string[] = [];
  const closeParent = () => { handled.push('parent'); removeParent(); };
  const closeChild = () => { handled.push('child'); removeChild(); };
  const event = escapeEvent();
  dismissOverlayOnEscape('parent', event, closeParent);
  dismissOverlayOnEscape('child', event, closeChild);
  dismissOverlayOnEscape('parent', event, closeParent);
  assert.deepEqual(handled, ['child']);
  assert.equal(event.defaultPrevented, true);
  assert.equal(event.cancelBubble, true);
  dismissOverlayOnEscape('parent', escapeEvent(true), closeParent);
  assert.equal(isTopOverlay('parent'), true);
  dismissOverlayOnEscape('parent', escapeEvent(), closeParent);
  assert.deepEqual(handled, ['child', 'parent']);
});

test('closing a modal child releases the scroll lock while a nonmodal parent stays open', t => {
  const { body, registerParent, registerChild } = fixture(t);
  assert.equal(hasOpenOverlay(), false);
  const removeParent = registerParent(false);
  assert.equal(body.style.overflow, 'scroll');
  const removeChild = registerChild();
  assert.equal(body.style.overflow, 'hidden');
  removeChild();
  assert.equal(isTopOverlay('parent'), true);
  assert.equal(hasOpenOverlay(), true);
  assert.equal(body.style.overflow, 'scroll');
  removeParent();
  assert.equal(hasOpenOverlay(), false);
});

test('removing modal overlays out of order keeps the lock until the last holder leaves', t => {
  const { body, registerParent, registerChild } = fixture(t);
  const removeParent = registerParent();
  const removeChild = registerChild();
  removeParent();
  assert.equal(isTopOverlay('child'), true);
  assert.equal(body.style.overflow, 'hidden');
  removeChild();
  assert.equal(body.style.overflow, 'scroll');
});

test('closing a child returns focus to its trigger within the parent', async t => {
  const { document, child, trigger, outside, registerParent, registerChild } = fixture(t);
  const removeParent = registerParent();
  const removeChild = registerChild();
  child.focus();
  removeChild();
  await Promise.resolve();
  assert.equal(document.activeElement, trigger);
  removeParent();
  await Promise.resolve();
  assert.equal(document.activeElement, outside);
});

test('simultaneously opened layers place the child on top and fall back to the parent container', async t => {
  const { document, child, parent, outside, registerParent, registerChild } = fixture(t);
  const removeChild = registerChild(outside);
  const removeParent = registerParent();
  assert.equal(isTopOverlay('child'), true);
  child.focus();
  removeChild();
  await Promise.resolve();
  assert.equal(document.activeElement, parent);
  removeParent();
  await Promise.resolve();
  assert.equal(document.activeElement, outside);
});

test('removing the parent before the focused child preserves the original external trigger', async t => {
  const { document, child, outside, registerParent, registerChild } = fixture(t);
  const removeParent = registerParent();
  const removeChild = registerChild();
  child.focus();
  removeParent();
  assert.equal(document.activeElement, child);
  removeChild();
  await Promise.resolve();
  assert.equal(document.activeElement, outside);
});

test('removing both layers in the same commit restores the external trigger', async t => {
  const { document, child, outside, registerParent, registerChild } = fixture(t);
  const removeParent = registerParent(false);
  const removeChild = registerChild();
  child.focus();
  removeChild();
  removeParent();
  document.activeElement = document.body;
  await Promise.resolve();
  assert.equal(document.activeElement, outside);
});
