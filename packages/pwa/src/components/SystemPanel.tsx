import React, { useEffect, useState } from 'react';
import {
  Activity,
  Bell,
  Clock,
  Fingerprint,
  Power,
  RefreshCw,
  RotateCcw,
  Save,
  ScrollText,
  Settings,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { api, relativeTime } from '../api';
import type { AuditEntry, ControlStatus, HostHealth, ScheduleItem, SkillMetadata } from '../types';

interface Props {
  health: HostHealth | null;
  control: ControlStatus | null;
  auditEntries: AuditEntry[];
  onRefreshAudit: () => void;
}

type SubTab = 'audit' | 'evolution' | 'guardian' | 'schedules' | 'settings';

export const SystemPanel: React.FC<Props> = ({
  health,
  control,
  auditEntries,
  onRefreshAudit,
}) => {
  const [subTab, setSubTab] = useState<SubTab>('audit');
  const [auditFilter, setAuditFilter] = useState<string>('all');
  const [skills, setSkills] = useState<SkillMetadata[]>([]);
  const [reviews, setReviews] = useState<Array<{ filename: string; content: string; createdAt: string }>>([]);
  const [memory, setMemory] = useState<{ working: string; projects: string }>({ working: '', projects: '' });
  const [schedules, setSchedules] = useState<ScheduleItem[]>([]);
  const [schedLabel, setSchedLabel] = useState('');
  const [schedPrompt, setSchedPrompt] = useState('');
  const [schedCron, setSchedCron] = useState('');

  // Editable Claude CLI model & Guardian config state
  const [claudeModel, setClaudeModel] = useState('opus-5.5');
  const [vncPassword, setVncPassword] = useState('');
  const [watchPct, setWatchPct] = useState(25);
  const [warnPct, setWarnPct] = useState(15);
  const [actPct, setActPct] = useState(8);
  const [protectPct, setProtectPct] = useState(4);

  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const loadEvolution = async () => {
    const res = await api.getEvolution();
    setSkills(res.skills);
    setReviews(res.reviews);
    setMemory(res.memory);
  };

  const loadSchedules = async () => {
    const res = await api.getSchedules();
    setSchedules(res.schedules);
  };

  const loadConfig = async () => {
    const cfg = (await api.getConfig()) as {
      vncPassword?: string;
      claude?: { model?: string; provider?: 'anthropic' | 'bedrock' | 'vertex' | 'custom'; binary?: string; baseUrl?: string };
      guardian?: { watchFreePercent?: number; warnFreePercent?: number; actFreePercent?: number; protectFreePercent?: number };
    };
    setVncPassword(cfg.vncPassword ?? '');
    if (cfg.claude?.model) {
      setClaudeModel(cfg.claude.model);
    }
    if (cfg.guardian) {
      if (cfg.guardian.watchFreePercent !== undefined) setWatchPct(cfg.guardian.watchFreePercent);
      if (cfg.guardian.warnFreePercent !== undefined) setWarnPct(cfg.guardian.warnFreePercent);
      if (cfg.guardian.actFreePercent !== undefined) setActPct(cfg.guardian.actFreePercent);
      if (cfg.guardian.protectFreePercent !== undefined) setProtectPct(cfg.guardian.protectFreePercent);
    }
  };

  useEffect(() => {
    if (subTab === 'audit') onRefreshAudit();
    if (subTab === 'evolution') void loadEvolution();
    if (subTab === 'schedules') void loadSchedules();
    if (subTab === 'settings') void loadConfig();
  }, [subTab]);

  const handleRunReview = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const rep = await api.runReview();
      setNotice(rep.summary);
      await loadEvolution();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Review failed');
    } finally {
      setBusy(false);
    }
  };

  const handleRollbackReview = async () => {
    if (!window.confirm('Roll back Steward home folder (~/.steward) to the previous git commit?')) return;
    setBusy(true);
    setNotice(null);
    try {
      const res = await api.rollbackReview();
      setNotice(res.message);
      await loadEvolution();
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Rollback failed');
    } finally {
      setBusy(false);
    }
  };

  const handleAddSchedule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!schedLabel.trim() || !schedPrompt.trim()) return;
    await api.addSchedule({
      label: schedLabel.trim(),
      prompt: schedPrompt.trim(),
      kind: schedCron.trim() ? 'cron' : 'once',
      cron: schedCron.trim() || undefined,
      runAt: schedCron.trim() ? undefined : new Date(Date.now() + 30 * 60_000).toISOString(),
    });
    setSchedLabel('');
    setSchedPrompt('');
    setSchedCron('');
    await loadSchedules();
  };

  const handleSaveConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    setNotice(null);
    try {
      await api.patchConfig({
        vncPassword: vncPassword || undefined,
        claude: {
          model: claudeModel || 'opus-5.5',
          provider: 'anthropic',
        },
        guardian: {
          watchFreePercent: Number(watchPct),
          warnFreePercent: Number(warnPct),
          actFreePercent: Number(actPct),
          protectFreePercent: Number(protectPct),
        },
      });
      setNotice('Saved Claude model/provider & memory guardian config.');
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Failed to save config');
    }
  };

  const handleRegisterPasskey = async () => {
    setNotice(null);
    try {
      const res = await api.registerPasskey();
      setNotice(res.verified ? 'Face ID / Passkey registered on this device.' : 'Passkey registration cancelled.');
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Passkey registration failed');
    }
  };

  const handleEnablePush = async () => {
    setNotice(null);
    try {
      await api.subscribePush();
      setNotice('Push notifications enabled for waiting/finished/error/memory alerts.');
    } catch (err) {
      setNotice(err instanceof Error ? err.message : 'Push setup failed');
    }
  };

  const handleQuitHost = async () => {
    if (!window.confirm('Quit Steward host app? All remote access will end immediately until restarted on the host.')) {
      return;
    }
    await api.quitHost();
    setNotice('Quit signal sent. Steward host is shutting down.');
  };

  const filteredAudit = auditFilter === 'all' ? auditEntries : auditEntries.filter((e) => e.actor === auditFilter);

  const tabs: Array<{ id: SubTab; label: string; icon: React.ReactNode }> = [
    { id: 'audit', label: 'Audit', icon: <ScrollText className="w-3.5 h-3.5" /> },
    { id: 'evolution', label: 'Skills', icon: <Sparkles className="w-3.5 h-3.5" /> },
    { id: 'guardian', label: 'Memory', icon: <Activity className="w-3.5 h-3.5" /> },
    { id: 'schedules', label: 'Timers', icon: <Clock className="w-3.5 h-3.5" /> },
    { id: 'settings', label: 'Config', icon: <Settings className="w-3.5 h-3.5" /> },
  ];

  return (
    <div className="px-3 py-2.5 pb-20 space-y-3">
      <div className="grid grid-cols-5 gap-1 bg-[#111827] p-1 rounded-xl border border-slate-800">
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => setSubTab(t.id)}
            className={`py-1.5 rounded-lg text-[11px] font-medium flex flex-col items-center gap-0.5 transition ${
              subTab === t.id ? 'bg-emerald-500/20 text-emerald-300' : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            {t.icon}
            {t.label}
          </button>
        ))}
      </div>

      {notice && (
        <div className="rounded-xl bg-emerald-950/50 border border-emerald-500/40 px-3 py-2 text-xs text-emerald-200">
          {notice}
        </div>
      )}

      {/* AUDIT LOG VIEWER (M6) */}
      {subTab === 'audit' && (
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
              Audit Log ({filteredAudit.length})
            </h3>
            <button type="button" onClick={onRefreshAudit} className="p-1.5 rounded-lg bg-slate-800 text-slate-300">
              <RefreshCw className="w-3.5 h-3.5" />
            </button>
          </div>
          <div className="flex gap-1 overflow-x-auto pb-1">
            {['all', 'phone', 'agent', 'watchdog', 'evolution', 'host'].map((actor) => (
              <button
                key={actor}
                type="button"
                onClick={() => setAuditFilter(actor)}
                className={`px-2.5 py-1 rounded-full text-[10px] font-medium capitalize shrink-0 border ${
                  auditFilter === actor
                    ? 'bg-emerald-500/20 border-emerald-500/50 text-emerald-300'
                    : 'bg-slate-900 border-slate-800 text-slate-400'
                }`}
              >
                {actor}
              </button>
            ))}
          </div>
          {filteredAudit.length === 0 ? (
            <div className="rounded-xl bg-[#111827] border border-slate-800 p-4 text-xs text-slate-400">
              No actions logged for this filter.
            </div>
          ) : (
            filteredAudit.map((e) => (
              <div key={e.id} className="rounded-xl bg-[#111827] border border-slate-800 p-2.5 space-y-1.5">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="font-semibold text-white">
                    {e.action}{' '}
                    <span className="text-slate-500 font-normal">· {e.actor}</span>
                  </span>
                  <span
                    className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${
                      e.outcome === 'ok'
                        ? 'bg-emerald-500/15 text-emerald-300'
                        : e.outcome === 'blocked' || e.outcome === 'denied'
                          ? 'bg-amber-500/15 text-amber-300'
                          : 'bg-rose-500/15 text-rose-300'
                    }`}
                  >
                    {e.outcome}
                  </span>
                </div>
                <p className="text-xs text-slate-300 break-words">{e.summary}</p>
                {e.screenshots && (e.screenshots.beforeUrl || e.screenshots.afterUrl) && (
                  <div className="grid grid-cols-2 gap-1.5 pt-1">
                    {e.screenshots.beforeUrl && (
                      <img src={e.screenshots.beforeUrl} alt="Before" className="rounded border border-slate-700 w-full" />
                    )}
                    {e.screenshots.afterUrl && (
                      <img src={e.screenshots.afterUrl} alt="After" className="rounded border border-slate-700 w-full" />
                    )}
                  </div>
                )}
                <div className="text-[10px] text-slate-500">{relativeTime(e.timestamp)} ago · state: {e.controlState}</div>
              </div>
            ))
          )}
        </div>
      )}

      {/* SELF-EVOLUTION & MEMORY (S2) */}
      {subTab === 'evolution' && (
        <div className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
              Skills ({skills.length})
            </h3>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={handleRollbackReview}
                disabled={busy}
                className="px-2 py-1 rounded-lg bg-slate-800 text-slate-200 text-xs flex items-center gap-1 disabled:opacity-50"
              >
                <RotateCcw className="w-3 h-3" /> Rollback
              </button>
              <button
                type="button"
                onClick={handleRunReview}
                disabled={busy}
                className="px-2.5 py-1 rounded-lg bg-emerald-500 text-slate-950 font-semibold text-xs disabled:opacity-50"
              >
                {busy ? 'Reviewing…' : 'Run Review'}
              </button>
            </div>
          </div>

          {skills.length === 0 ? (
            <div className="rounded-xl bg-[#111827] border border-slate-800 p-3.5 text-xs text-slate-400">
              Steward reviews your last 7 days of activity every 3 days and turns repeated work (3+ times) into skills here.
            </div>
          ) : (
            skills.map((s) => (
              <div key={s.name} className="rounded-xl bg-[#111827] border border-slate-800 p-3 space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-white">{s.name}</span>
                  <span
                    className={`px-2 py-0.5 rounded-full text-[10px] font-medium ${
                      s.status === 'active'
                        ? 'bg-emerald-500/15 text-emerald-300'
                        : s.status === 'pending_review'
                          ? 'bg-amber-500/15 text-amber-300'
                          : 'bg-slate-800 text-slate-400'
                    }`}
                  >
                    {s.status}
                  </span>
                </div>
                <p className="text-[11px] text-slate-400">{s.description}</p>
                {s.status === 'pending_review' && (
                  <div className="flex gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => void api.setSkillStatus(s.name, 'active').then(loadEvolution)}
                      className="flex-1 py-1 rounded-lg bg-emerald-500 text-slate-950 font-semibold text-xs"
                    >
                      Approve Skill
                    </button>
                    <button
                      type="button"
                      onClick={() => void api.setSkillStatus(s.name, 'disabled').then(loadEvolution)}
                      className="flex-1 py-1 rounded-lg bg-slate-800 text-slate-300 font-semibold text-xs"
                    >
                      Disable
                    </button>
                  </div>
                )}
              </div>
            ))
          )}

          <div className="rounded-xl bg-[#111827] border border-slate-800 p-3 space-y-2">
            <div className="text-xs font-semibold text-slate-300">Working Memory (24h)</div>
            <pre className="text-[11px] text-slate-400 whitespace-pre-wrap max-h-36 overflow-y-auto">
              {memory.working || '(empty)'}
            </pre>
            <div className="text-xs font-semibold text-slate-300 pt-1">Known Projects</div>
            <pre className="text-[11px] text-slate-400 whitespace-pre-wrap max-h-36 overflow-y-auto">
              {memory.projects || '(empty)'}
            </pre>
          </div>

          {reviews.length > 0 && (
            <div className="rounded-xl bg-[#111827] border border-slate-800 p-3 space-y-1.5">
              <div className="text-xs font-semibold text-slate-300">Latest Review Report</div>
              <pre className="text-[11px] text-slate-400 whitespace-pre-wrap max-h-40 overflow-y-auto">
                {reviews[0].content}
              </pre>
            </div>
          )}
        </div>
      )}

      {/* MEMORY GUARDIAN DASHBOARD (G1) */}
      {subTab === 'guardian' && (
        <div className="space-y-3">
          <div className="rounded-xl bg-[#111827] border border-slate-800 p-3.5 space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-white">Memory Guardian</span>
              <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold uppercase bg-slate-800 text-emerald-300">
                {health?.guardianLevel ?? 'normal'}
              </span>
            </div>
            <div className="grid grid-cols-3 gap-2 text-center">
              <div className="rounded-lg bg-slate-900 p-2">
                <div className="text-[10px] text-slate-400">Free RAM</div>
                <div className="text-sm font-semibold text-white">{health ? `${health.memoryFreePercent}%` : '—'}</div>
              </div>
              <div className="rounded-lg bg-slate-900 p-2">
                <div className="text-[10px] text-slate-400">Swap Used</div>
                <div className="text-sm font-semibold text-white">{health ? `${health.swapUsedMb} MB` : '—'}</div>
              </div>
              <div className="rounded-lg bg-slate-900 p-2">
                <div className="text-[10px] text-slate-400">Steward RSS</div>
                <div className="text-sm font-semibold text-emerald-300">
                  {health ? `${health.stewardRssMb + health.watchdogRssMb} MB` : '—'}
                </div>
              </div>
            </div>
          </div>

          <div className="rounded-xl bg-[#111827] border border-slate-800 p-3 space-y-1.5">
            <div className="text-xs font-semibold text-slate-300">Top Processes</div>
            {(health?.topProcesses ?? []).length === 0 ? (
              <div className="text-xs text-slate-500">Waiting for watchdog telemetry…</div>
            ) : (
              health!.topProcesses.slice(0, 8).map((p) => (
                <div key={p.pid} className="flex items-center justify-between text-xs py-1 border-b border-slate-800/70 last:border-0">
                  <div className="truncate pr-2">
                    <span className="text-slate-200 font-medium">{p.name}</span>
                    <span className="text-[10px] text-slate-500 ml-1.5">
                      {p.category}{p.protected ? ' · protected' : ''}
                    </span>
                  </div>
                  <span className="text-slate-300 tabular-nums shrink-0">{Math.round(p.rssMb)} MB</span>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* REMINDERS & SCHEDULES (A6) */}
      {subTab === 'schedules' && (
        <div className="space-y-3">
          <form onSubmit={handleAddSchedule} className="rounded-xl bg-[#111827] border border-slate-800 p-3 space-y-2">
            <div className="text-xs font-semibold text-white">New Reminder or Check</div>
            <input
              type="text"
              value={schedLabel}
              onChange={(e) => setSchedLabel(e.target.value)}
              placeholder="Label (e.g. Check Codex run)"
              className="w-full rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 text-xs text-white"
              required
            />
            <input
              type="text"
              value={schedPrompt}
              onChange={(e) => setSchedPrompt(e.target.value)}
              placeholder="Instruction for Steward"
              className="w-full rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 text-xs text-white"
              required
            />
            <input
              type="text"
              value={schedCron}
              onChange={(e) => setSchedCron(e.target.value)}
              placeholder="Optional cron (e.g. 0 18 * * *) — blank = +30m once"
              className="w-full rounded-lg bg-slate-950 border border-slate-700 px-3 py-2 text-xs text-white"
            />
            <button
              type="submit"
              className="w-full py-2 rounded-lg bg-emerald-500 text-slate-950 font-semibold text-xs"
            >
              Add Schedule
            </button>
          </form>

          {schedules.map((s) => (
            <div key={s.id} className="rounded-xl bg-[#111827] border border-slate-800 p-3 flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="text-xs font-semibold text-white">{s.label}</div>
                <div className="text-[11px] text-slate-400 truncate">{s.prompt}</div>
                <div className="text-[10px] text-slate-500 mt-0.5">
                  {s.kind === 'cron' ? `Cron: ${s.cron}` : `Once: ${s.runAt ? new Date(s.runAt).toLocaleString() : 'pending'}`}
                </div>
              </div>
              <button
                type="button"
                onClick={() => void api.deleteSchedule(s.id).then(loadSchedules)}
                className="p-1.5 rounded-lg bg-slate-800 text-rose-300"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            </div>
          ))}
        </div>
      )}

      {/* SECURITY, MODEL/PROVIDER CONFIG (A2), GUARDIAN THRESHOLDS (G1), PUSH, PASSKEY & KILL SWITCH */}
      {subTab === 'settings' && (
        <div className="space-y-2.5">
          <button
            type="button"
            onClick={handleRegisterPasskey}
            className="w-full rounded-xl bg-[#111827] border border-slate-800 p-3.5 flex items-center justify-between text-left"
          >
            <div className="flex items-center gap-2.5">
              <Fingerprint className="w-5 h-5 text-emerald-400" />
              <div>
                <div className="text-xs font-semibold text-white">Enable Face ID / Passkey</div>
                <div className="text-[11px] text-slate-400">Unlock Steward with device biometrics</div>
              </div>
            </div>
          </button>

          <button
            type="button"
            onClick={handleEnablePush}
            className="w-full rounded-xl bg-[#111827] border border-slate-800 p-3.5 flex items-center justify-between text-left"
          >
            <div className="flex items-center gap-2.5">
              <Bell className="w-5 h-5 text-sky-400" />
              <div>
                <div className="text-xs font-semibold text-white">Enable Push Notifications</div>
                <div className="text-[11px] text-slate-400">Alerts for waiting, finished, errors, memory</div>
              </div>
            </div>
          </button>

          <form onSubmit={handleSaveConfig} className="rounded-xl bg-[#111827] border border-slate-800 p-3.5 space-y-2.5">
            <div className="text-xs font-semibold text-white">Claude CLI Brain (Anthropic)</div>
            <div>
              <label className="block text-[10px] text-slate-400 mb-1">Default Model</label>
              <select
                value={claudeModel}
                onChange={(e) => setClaudeModel(e.target.value)}
                className="w-full rounded-lg bg-slate-950 border border-slate-700 px-2.5 py-2 text-xs text-white focus:outline-none focus:border-emerald-500"
              >
                <option value="opus-5.5">Claude Opus 5.5 (Default)</option>
                <option value="opus">Claude Opus (Latest)</option>
                <option value="sonnet">Claude Sonnet</option>
                <option value="haiku">Claude Haiku</option>
              </select>
            </div>

            <div>
              <label className="block text-[10px] text-slate-400 mb-1">VNC Screen Sharing Password (optional)</label>
              <input
                type="password"
                value={vncPassword}
                onChange={(e) => setVncPassword(e.target.value)}
                placeholder="Leave blank if passwordless local VNC"
                className="w-full rounded-lg bg-slate-950 border border-slate-700 px-2.5 py-1.5 text-xs text-white"
              />
            </div>

            <div className="text-xs font-semibold text-white pt-1">Memory Guardian Free % Thresholds (G1)</div>
            <div className="grid grid-cols-4 gap-1.5">
              {[
                { label: 'Watch', val: watchPct, set: setWatchPct },
                { label: 'Warn', val: warnPct, set: setWarnPct },
                { label: 'Act', val: actPct, set: setActPct },
                { label: 'Protect', val: protectPct, set: setProtectPct },
              ].map((item) => (
                <div key={item.label}>
                  <label className="block text-[10px] text-slate-400 mb-0.5">{item.label}</label>
                  <input
                    type="number"
                    min={1}
                    max={80}
                    value={item.val}
                    onChange={(e) => item.set(Number(e.target.value))}
                    className="w-full rounded-lg bg-slate-950 border border-slate-700 px-2 py-1 text-xs text-white"
                  />
                </div>
              ))}
            </div>

            <button
              type="submit"
              className="w-full py-2 rounded-lg bg-emerald-500 text-slate-950 font-semibold text-xs flex items-center justify-center gap-1.5"
            >
              <Save className="w-3.5 h-3.5" /> Save Config
            </button>
          </form>

          <div className="rounded-xl bg-[#111827] border border-slate-800 p-3.5 space-y-2">
            <div className="text-xs font-semibold text-white">Startup Control State (after reboot)</div>
            <div className="grid grid-cols-2 gap-2">
              {(['paused', 'active'] as const).map((st) => (
                <button
                  key={st}
                  type="button"
                  onClick={() => void api.patchConfig({ startupState: st }).then(() => setNotice(`Startup state set to ${st}`))}
                  className={`py-2 rounded-lg text-xs font-semibold border capitalize ${
                    control?.startupState === st
                      ? 'bg-emerald-500/20 border-emerald-500 text-emerald-300'
                      : 'bg-slate-900 border-slate-700 text-slate-400'
                  }`}
                >
                  {st}
                </button>
              ))}
            </div>
          </div>

          <button
            type="button"
            onClick={handleQuitHost}
            className="w-full rounded-xl bg-rose-950/50 border border-rose-500/40 p-3.5 flex items-center gap-2.5 text-left"
          >
            <Power className="w-5 h-5 text-rose-400" />
            <div>
              <div className="text-xs font-semibold text-rose-200">Quit Steward Host (Kill Switch)</div>
              <div className="text-[11px] text-rose-300/80">Immediately cuts all remote access until restarted</div>
            </div>
          </button>
        </div>
      )}
    </div>
  );
};
