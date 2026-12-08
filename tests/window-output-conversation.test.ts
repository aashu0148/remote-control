import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  analyzeAgentOutput,
  parseWindowConversation,
} from '../packages/shared/src/index.js';

describe('Window output conversation parser & chrome stripper', () => {
  it('strips Conductor sidebar/composer chrome, separates user vs agent turns, and rejoins inline links', () => {
    const raw = [
      "Anshul sharma's Mac",
      "Today's agenda check",
      'Xero accounting and project overview',
      'Sync/upstream 2026 12 07',
      'fix: the Gauges list shows overdue gauges as Out-of-Calibration',
      'feat(production): job Production Record with review, confirm and PDF',
      'bom/bop redesign',
      'FREE',
      "Today's agenda check",
      'what is my agenda for today?',
      '10:53 AM',
      'Learn:',
      'the balance sheet, and how year-end closing brings balances to zero.',
      'Calendar:',
      '“Social bot MVP” 7:30–8:15 pm.',
      'Please make the Balance Sheet guide mobile responsive and publish it.',
      '11:38 AM',
      'The mobile guide is live:',
      'https://host-html-user.com/p/hbqg48',
      '. It’s on the free plan, so the link stops working in 3 days.',
      'Agenda left today:',
      'Projects overview and walkthrough.',
      'Thanks. I checked',
      'https://host-html-user.com/p/hbqg48',
      'at 390px myself. No more work needed.',
      '11:42 AM',
      'Good, the balance sheet guide is done and nothing is committed.',
      'What do you want to work on?',
      '⌘',
      'L',
      'to focus',
    ].join('\n');

    const conv = parseWindowConversation(raw, {
      app: 'Conductor',
      title: 'Conductor',
      agentKind: 'conductor',
      source: 'accessibility',
    });

    expect(conv.mode).toBe('chat');
    expect(conv.chatTitle).toBe("Today's agenda check");
    expect(conv.strippedChromeLines).toBeGreaterThanOrEqual(10);
    expect(conv.messages).toHaveLength(6);

    expect(conv.messages[0]).toMatchObject({ role: 'user', speaker: 'You', timestamp: '10:53 AM' });
    expect(conv.messages[1]).toMatchObject({ role: 'assistant', speaker: 'Conductor', timestamp: '10:53 AM' });
    expect(conv.messages[2]).toMatchObject({ role: 'user', speaker: 'You', timestamp: '11:38 AM' });
    expect(conv.messages[3]).toMatchObject({ role: 'assistant', speaker: 'Conductor', timestamp: '11:38 AM' });
    expect(conv.messages[4]).toMatchObject({ role: 'user', speaker: 'You', timestamp: '11:42 AM' });
    expect(conv.messages[5]).toMatchObject({ role: 'assistant', speaker: 'Conductor', timestamp: '11:42 AM' });

    // Inline links & labels rejoined cleanly with paragraph separation
    const reply2 = conv.messages[3].blocks[0];
    expect(reply2.kind).toBe('markdown');
    if (reply2.kind === 'markdown') {
      expect(reply2.content).toContain('The mobile guide is live: https://host-html-user.com/p/hbqg48. It’s on the free plan');
      expect(reply2.content).toContain('\n\n**Agenda left today:** Projects overview and walkthrough.');
    }

    const user3 = conv.messages[4].blocks[0];
    expect(user3.kind).toBe('markdown');
    if (user3.kind === 'markdown') {
      expect(user3.content).toContain('Thanks. I checked https://host-html-user.com/p/hbqg48 at 390px myself.');
    }

    // Sidebar/chrome noise completely removed from cleanText
    expect(conv.cleanText).not.toContain("Anshul sharma's Mac");
    expect(conv.cleanText).not.toContain('Xero accounting');
    expect(conv.cleanText).not.toContain('FREE');
    expect(conv.cleanText).not.toContain('What do you want to work on?');
    expect(conv.cleanText).not.toContain('to focus');
  });

  it('collapses Conductor mid-run tools summary and raw shell commands with short labels', () => {
    const raw = [
      "Anshul sharma's Mac",
      "Today's agenda check",
      'FREE',
      "Today's agenda check",
      'Publish the mobile guide and reply with the public URL.',
      '11:38 AM',
      '12 tools, 2 messages',
      "No API key is set, so I'll publish through the site's own upload form in your signed-in Chrome.",
      "Load the file into the site's upload input",
      `C=~/coding/my-attempts/tools/chrome/chrome.sh; T=770440112; curl -s -o /dev/null http://127.0.0.1:8765/balance-sheet-guide.html; cat > /tmp/bs-mobile/up1.js <<'EOF'`,
      "(function(){ window.__up = 'pending';",
      "fetch('http://127.0.0.1:8765/balance-sheet-guide.html').then(r=>r.text());",
      '})()',
      'EOF',
      "$C js $T /tmp/bs-mobile/up1.js; sleep 3; echo 'window.__up' | $C js $T - 1m, 34.9s",
      'Add a follow up',
    ].join('\n');

    const conv = parseWindowConversation(raw, {
      app: 'Conductor',
      title: 'Conductor',
      agentKind: 'conductor',
      source: 'accessibility',
    });

    expect(conv.messages).toHaveLength(2);
    const assistant = conv.messages[1];
    expect(assistant.role).toBe('assistant');

    const toolBlock = assistant.blocks.find((b) => b.kind === 'tool');
    expect(toolBlock).toEqual({
      kind: 'tool',
      toolName: 'Tools',
      label: '12 tools, 2 messages',
      defaultCollapsed: true,
    });

    const codeBlock = assistant.blocks.find((b) => b.kind === 'code');
    expect(codeBlock).toBeDefined();
    if (codeBlock?.kind === 'code') {
      expect(codeBlock.defaultCollapsed).toBe(true);
      expect(codeBlock.language).toBe('bash');
      expect(codeBlock.label).toContain("Load the file into the site's upload input");
      expect(codeBlock.code).toContain('curl -s -o /dev/null');
      expect(codeBlock.code).not.toContain('1m, 34.9s');
    }

    expect(conv.cleanText).not.toContain('Add a follow up');
  });

  it('parses Antigravity AX headings, deduplicates headers, and strips chrome', () => {
    const raw = [
      'remote-control',
      'Restart to Update',
      '→',
      '## Conversation Log',
      'Conversation Log',
      '## You said',
      'You said',
      'Fix the mobile output screen.',
      '',
      '1. Strip sidebar noise',
      '2. Render markdown cleanly',
      '2m ago',
      '## Agent working',
      'Agent working',
      'Exploring repository structure and task architecture',
      '1m 59s',
      'Ask anything, @ to mention, / for actions',
    ].join('\n');

    const conv = parseWindowConversation(raw, {
      app: 'Antigravity',
      title: 'Redesign Mobile Output View',
      agentKind: 'antigravity',
      source: 'accessibility',
    });

    expect(conv.messages).toHaveLength(2);
    expect(conv.messages[0]).toMatchObject({ role: 'user', speaker: 'You', timestamp: '2m ago' });
    expect(conv.messages[1]).toMatchObject({ role: 'assistant', speaker: 'Antigravity', duration: '1m 59s' });
    expect(conv.messages[1].blocks[0]).toMatchObject({
      kind: 'status',
      label: 'Agent working',
      detail: 'Exploring repository structure and task architecture',
      duration: '1m 59s',
    });
    expect(conv.cleanText).not.toContain('Restart to Update');
    expect(conv.cleanText).not.toContain('Ask anything, @ to mention');
  });

  it('parses VS Code Claude tool calls, reconstructs transposed AX tables, and strips footer chrome', () => {
    const raw = [
      'Bash',
      'Run the full gate again',
      'IN',
      'cd /repo && bash tools/build/gate.sh',
      'OUT',
      'GATE PASS',
      'exit 0',
      '11:31 AM',
      'The four pending items are done.',
      'LOW-tier draw counts',
      '(budget 80 draws, 80k triangles):',
      'Stage',
      'Spots',
      'Draws',
      'Triangles',
      'market',
      '4',
      '28–47',
      '≤ 62k',
      'hub',
      '5',
      '31–41',
      '≤ 34k',
      'Stage',
      'market',
      'hub',
      'Spots',
      '4',
      '5',
      'Draws',
      '28–47',
      '31–41',
      'Triangles',
      '≤ 62k',
      '≤ 34k',
      'Stage',
      'Spots',
      'Draws',
      'Triangles',
      '## You: Commit the 8 files now…',
      'You: Commit the 8 files now…',
      '11:34 AM',
      'Commit the 8 files now without pushing.',
      'Thought for 1s',
      '11:34 AM',
      'The 8 files are committed as',
      '4ab01767',
      'and nothing was pushed.',
      '$ git log --oneline -1',
      '4ab01767 feat: eyrie canyon rock',
      '$ git status --short',
      '(empty)',
      "You've used 94% of your weekly limit · resets in 18h",
      '·',
      '⌘ Esc to focus or unfocus Claude',
      '59m',
      'Opus 5.5',
      'High',
      'Auto',
    ].join('\n');

    const conv = parseWindowConversation(raw, {
      app: 'Code',
      title: 'Chapter 1 props — sword-game',
      agentKind: 'vscode',
      source: 'accessibility',
    });

    expect(conv.messages).toHaveLength(3);
    expect(conv.messages[0].role).toBe('assistant');
    expect(conv.messages[1]).toMatchObject({ role: 'user', speaker: 'You', timestamp: '11:34 AM' });
    expect(conv.messages[2]).toMatchObject({ role: 'assistant', timestamp: '11:34 AM' });

    // Tool call collapsed by default
    const bashTool = conv.messages[0].blocks.find((b) => b.kind === 'tool');
    expect(bashTool).toMatchObject({
      kind: 'tool',
      toolName: 'Bash',
      label: 'Run the full gate again',
      input: 'cd /repo && bash tools/build/gate.sh',
      output: 'GATE PASS\nexit 0',
      defaultCollapsed: true,
    });

    // Reconstructed GFM table
    const mdBlock = conv.messages[0].blocks.find((b) => b.kind === 'markdown');
    expect(mdBlock?.kind).toBe('markdown');
    if (mdBlock?.kind === 'markdown') {
      expect(mdBlock.content).toContain('| Stage | Spots | Draws | Triangles |');
      expect(mdBlock.content).toContain('| market | 4 | 28–47 | ≤ 62k |');
      expect(mdBlock.content).toContain('| hub | 5 | 31–41 | ≤ 34k |');
    }

    // Inline code span rejoined & shell commands collapsed without mangling "$ git status"
    const replyMd = conv.messages[2].blocks.find((b) => b.kind === 'markdown');
    expect(replyMd?.kind).toBe('markdown');
    if (replyMd?.kind === 'markdown') {
      expect(replyMd.content).toBe('The 8 files are committed as `4ab01767` and nothing was pushed.');
    }
    const shellBlock = conv.messages[2].blocks.find((b) => b.kind === 'code');
    expect(shellBlock?.kind).toBe('code');
    if (shellBlock?.kind === 'code') {
      expect(shellBlock.defaultCollapsed).toBe(true);
      expect(shellBlock.code).toContain('$ git status --short');
      expect(shellBlock.code).not.toContain('**$ git status');
    }

    // Footer chrome stripped
    expect(conv.cleanText).not.toContain('weekly limit');
    expect(conv.cleanText).not.toContain('Opus 5.5');
    expect(conv.cleanText).not.toContain('Esc to focus');
  });

  it('parses Terminal buffers cleanly, stripping ANSI codes and 80x24 blank padding', () => {
    const raw = [
      'Last login: Tue Dec  8 10:12:04 on ttys001',
      '\u001b[32maashu@Aashus-MacBook-Pro ~\u001b[0m | $ git status -s',
      ' M packages/pwa/src/components/WindowDetail.tsx',
      'aashu@Aashus-MacBook-Pro ~ | $ npm run typecheck',
      'All 4 packages passed typecheck.',
      'aashu@Aashus-MacBook-Pro ~ | $ ',
      '',
      '',
      '',
      '',
    ].join('\n');

    const conv = parseWindowConversation(raw, {
      app: 'Terminal',
      title: 'aashu — -bash — 80×24',
      agentKind: 'terminal',
      source: 'terminal',
    });

    expect(conv.mode).toBe('terminal');
    expect(conv.strippedChromeLines).toBeGreaterThanOrEqual(4);
    expect(conv.messages.some((m) => m.role === 'terminal')).toBe(true);

    const codeBlocks = conv.messages.flatMap((m) => m.blocks).filter((b) => b.kind === 'code');
    expect(codeBlocks).toHaveLength(2);
    expect(codeBlocks[0]).toMatchObject({ label: '$ git status -s', defaultCollapsed: true });
    expect(codeBlocks[1]).toMatchObject({ label: '$ npm run typecheck', defaultCollapsed: true });

    const readyStatus = conv.messages.flatMap((m) => m.blocks).find((b) => b.kind === 'status' && b.label === 'Prompt ready');
    expect(readyStatus).toBeDefined();
    expect(conv.cleanText).not.toContain('\u001b[');
  });

  it('handles empty text and produces clean oneLineStatus via analyzeAgentOutput', () => {
    const empty = parseWindowConversation('   \n\n  ', { app: 'Conductor', agentKind: 'conductor' });
    expect(empty.messages).toEqual([]);
    expect(empty.cleanText).toBe('');

    const analyzed = analyzeAgentOutput(
      "Anshul sharma's Mac\nFREE\nHello\n10:53 AM\nAll tests pass.\nWhat do you want to work on?\n⌘\nL\nto focus",
      undefined,
      120,
      300,
      { app: 'Conductor', agentKind: 'conductor', source: 'accessibility' },
    );
    expect(analyzed.conversation?.messages).toHaveLength(2);
    expect(analyzed.oneLineStatus).toContain('All tests pass.');
    expect(analyzed.oneLineStatus).not.toContain('to focus');
    expect(analyzed.cleanText).not.toContain('to focus');
  });

  it('enforces mobile-only PWA rules in WindowConversationView and WindowDetail', async () => {
    const convSrc = await fs.readFile(
      path.resolve('packages/pwa/src/components/WindowConversationView.tsx'),
      'utf8',
    );
    const detailSrc = await fs.readFile(
      path.resolve('packages/pwa/src/components/WindowDetail.tsx'),
      'utf8',
    );

    // No desktop breakpoints
    expect(convSrc).not.toMatch(/\b(?:md|lg|xl|2xl):/);
    expect(detailSrc).not.toMatch(/\b(?:md|lg|xl|2xl):/);

    // 44px touch targets & overflow containment
    expect(convSrc).toContain('min-h-[44px]');
    expect(convSrc).toContain('overflow-x-auto');
    expect(detailSrc).toContain('overflow-x-hidden');
    expect(detailSrc).toContain('output?.conversation?.cleanText');
  });
});
