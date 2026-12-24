# Live conversation — implementation plan

**Spec / source:** `/Users/aashu/coding/my-attempts/remote-control/docs/steward-live.html` and matching Chat bottom bar

**Branch:** main

## Progress
- [x] Task 1: Make notifications compact
- [x] Task 2: Unify Live and Chat input
- [x] Task 3: Pin the Mac above the shared thread and promote Live
- [x] Task 4: Verify mobile flows

## Dependencies
Tasks 1 and 2 are independent. Task 3 needs 2. Task 4 needs all three.

## Task 1: Make notifications compact

**Depends on:** none

**Files:**
- Modify: `/Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/components/Toast.tsx`
- Modify: `/Users/aashu/coding/my-attempts/remote-control/tests/pwa-toast.test.ts`
- Copy from (precedent): `/Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/components/Toast.tsx`

**Steps:**
1. Keep swipe, duration, error text and dismissal. Use a compact top pill and allow longer messages to wrap. Test text selection.

**Verify:**
```bash
npm test -- tests/pwa-toast.test.ts
# Expected: All toast tests pass
```

**Out of scope:** Notification delivery

## Task 2: Unify Live and Chat input

**Depends on:** none

**Files:**
- Modify: `/Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/components/GeneralChat.tsx`
- Modify: `/Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/components/HandsFreeVoiceDock.tsx`
- Copy from (precedent): `/Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/components/GeneralChat.tsx`

**Steps:**
1. Support a Live presentation of the general conversation. Reuse the running turn, captions, mute, keyboard, mic, queue, stop, approval and streaming reply controls. Keep direct window typing separate. Match the rounded composer, labeled hands-free action and mint accents on both pages.

**Verify:**
```bash
npm -w @steward/pwa run typecheck
# Expected: Exit 0
```

**Out of scope:** Other chat channels and speech engine changes

## Task 3: Pin the Mac above the shared thread and promote Live

**Depends on:** 2

**Files:**
- Modify: `/Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/App.tsx`
- Modify: `/Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/components/LiveView.tsx`
- Modify: `/Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/router.ts`
- Modify: `/Users/aashu/coding/my-attempts/remote-control/tests/pwa-url-routing.test.ts`
- Copy from (precedent): `/Users/aashu/coding/my-attempts/remote-control/packages/pwa/src/components/LiveView.tsx`

**Steps:**
1. Route the center tab to the adaptive desktop stream. Keep GeneralChat mounted between Live and Chat, with the live window in client context and separate direct relay. Use existing target, quality and speed sheets. Keep transport nodes stable through expand, pinch and zoom. Show messages while working and preserve manual scroll. Test Live route selection.

**Verify:**
```bash
npm run build:pwa
# Expected: Typecheck and Vite build succeed
```

**Out of scope:** Stream codec and host changes

## Task 4: Verify mobile flows

**Depends on:** 1, 2, 3

**Files:**
- Copy from (precedent): `/Users/aashu/coding/my-attempts/remote-control/docs/steward-live.html`

**Steps:**
1. Exercise a local PWA in Chrome with fixture responses at 375–430 px. Check the Live tab, typed requests and replies, voice controls, zoom, toast dismissal and switching to Chat.

**Verify:**
```bash
npm test -- tests/pwa-render-stability.test.ts tests/pwa-theme.test.ts tests/pwa-url-routing.test.ts tests/pwa-toast.test.ts tests/chat-queue-and-voice.test.ts
# Expected: All five test suites pass
```

**Out of scope:** Deployment and real Mac actions
