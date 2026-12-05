import React, { useEffect, useState } from 'react';
import {
  Activity,
  Bell,
  ChevronDown,
  ChevronRight,
  Clock,
  Eye,
  EyeOff,
  Fingerprint,
  LogOut,
  Pause,
  Play,
  Power,
  RefreshCw,
  RotateCcw,
  Save,
  ScrollText,
  Settings,
  Shield,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { api, relativeTimeAgo, relativeTimeUntil } from '../api';
import type { AuditEntry, ControlStatus, HostHealth, ScheduleItem, SkillMetadata } from '../types';
import { ConfirmSheet } from './BottomSheet';
import { ThemeSegmentedControl } from './ThemeControl';

export type SystemSubTab = 'audit' | 'guardian' | 'evolution' | 'schedules' | 'settings';

interface Props {
  initialSubTab?: SystemSubTab;
  health: HostHealth | null;
  control: ControlStatus | null;
  auditEntries: AuditEntry[];
  onRefreshAudit: () => void;
  onPreviewImage: (url: string, caption: string) => void;
  onNotify: (title: string, body: string) => void;
  onLoggedOut: () => void;
}

type ScheduleTimingMode = '15m' | '30m' | '60m' | 'daily18' | 'cron';

export const SystemPanel: React.FC<Props> = ({
  initialSubTab = 'audit',
  health,
  control,
  auditEntries,
  onRefreshAudit,
  onPreviewImage,
  onNotify,
  onLoggedOut,
}) => {
  const [subTab, setSubTab] = useState<SystemSubTab>(initialSubTab);
  const [auditFilter, setAuditFilter] = useState<string>('all');
  const [skills, setSkills] = useState<SkillMetadata[]>([]);
  const [reviews, setReviews] = useState<Array<{ filename: string; content: string; createdAt: string }>>([]);
  const [memory, setMemory] = useState<{ working: string; projects: string }>({ working: '', projects: '' });
  const [expandedMemory, setExpandedMemory] = useState<'working' | 'projects' | 'review' | null>(null);

  const [schedules, setSchedules] = useState<ScheduleItem[]>([]);
  const [schedLabel, setSchedLabel] = useState('');
  const [schedPrompt, setSchedPrompt] = useState('');
  const [schedTiming, setSchedTiming] = useState<ScheduleTimingMode>('30m');
  const [schedCron, setSchedCron] = useState('0 18 * * *');

  // Config state (preserves existing provider/binary/baseUrl)
  const [claudeModel, setClaudeModel] = useState('opus');
  const [claudeProvider, setClaudeProvider] = useState<'anthropic' | 'bedrock' | 'vertex' | 'custom'>('anthropic');
  const [vncPassword, setVncPassword] = useState('');
  const [showVncPass, setShowVncPass] = useState(false);
  const [watchPct, setWatchPct] = useState(25);
  const [warnPct, setWarnPct] = useState(15);
  const [actPct, setActPct] = useState(8);
  const [protectPct, setProtectPct] = useState(4);
  const [startupState, setStartupState] = useState<'paused' | 'active'>(control?.startupState ?? 'paused');
  const [autoYieldOnHumanInput, setAutoYieldOnHumanInput] = useState<boolean>(
    control?.autoYieldOnHumanInput ?? true,
  );

  const [busy, setBusy] = useState(false);
  const [showRollbackConfirm, setShowRollbackConfirm] = useState(false);
  const [showQuitConfirm, setShowQuitConfirm] = useState(false);

  useEffect(() => {
    setSubTab(initialSubTab);
  }, [initialSubTab]);

  useEffect(() => {
    if (control?.startupState) setStartupState(control.startupState);
    if (typeof control?.autoYieldOnHumanInput === 'boolean') {
      setAutoYieldOnHumanInput(control.autoYieldOnHumanInput);
    }
  }, [control?.startupState, control?.autoYieldOnHumanInput]);

  const loadEvolution = async () => {
    try {
      const res = await api.getEvolution();
      setSkills(res.skills);
      setReviews(res.reviews);
      setMemory(res.memory);
    } catch (err) {
      onNotify('Skills', err instanceof Error ? err.message : 'Failed to load evolution state');
    }
  };

  const loadSchedules = async () => {
    try {
      const res = await api.getSchedules();
      setSchedules(res.schedules);
    } catch (err) {
      onNotify('Timers', err instanceof Error ? err.message : 'Failed to load schedules');
    }
  };

  const loadConfig = async () => {
    try {
      const cfg = (await api.getConfig()) as {
        vncPassword?: string;
        startupState?: 'paused' | 'active';
        autoYieldOnHumanInput?: boolean;
        claude?: { model?: string; provider?: 'anthropic' | 'bedrock' | 'vertex' | 'custom' };
        guardian?: { watchFreePercent?: number; warnFreePercent?: number; actFreePercent?: number; protectFreePercent?: number };
      };
      setVncPassword(cfg.vncPassword ?? '');
      if (cfg.startupState) setStartupState(cfg.startupState);
      if (typeof cfg.autoYieldOnHumanInput === 'boolean') setAutoYieldOnHumanInput(cfg.autoYieldOnHumanInput);
      if (cfg.claude?.model) setClaudeModel(cfg.claude.model);
      if (cfg.claude?.provider) setClaudeProvider(cfg.claude.provider);
      if (cfg.guardian) {
        if (cfg.guardian.watchFreePercent !== undefined) setWatchPct(cfg.guardian.watchFreePercent);
        if (cfg.guardian.warnFreePercent !== undefined) setWarnPct(cfg.guardian.warnFreePercent);
        if (cfg.guardian.actFreePercent !== undefined) setActPct(cfg.guardian.actFreePercent);
        if (cfg.guardian.protectFreePercent !== undefined) setProtectPct(cfg.guardian.protectFreePercent);
      }
    } catch (err) {
      onNotify('Settings', err instanceof Error ? err.message : 'Failed to load config');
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
    try {
      const rep = await api.runReview();
      onNotify('Review Complete', rep.summary);
      await loadEvolution();
    } catch (err) {
      onNotify('Review Failed', err instanceof Error ? err.message : 'Could not run review');
    } finally {
      setBusy(false);
    }
  };

  const handleRollbackConfirmed = async () => {
    setBusy(true);
    try {
      const res = await api.rollbackReview();
      setShowRollbackConfirm(false);
      onNotify('Rolled Back', res.message);
      await loadEvolution();
    } catch (err) {
      setShowRollbackConfirm(false);
      onNotify('Rollback Failed', err instanceof Error ? err.message : 'Could not roll back');
    } finally {
      setBusy(false);
    }
  };

  const handleAddSchedule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!schedLabel.trim() || !schedPrompt.trim()) return;
    setBusy(true);
    try {
      const isCron = schedTiming === 'daily18' || schedTiming === 'cron';
      const minutesOffset = schedTiming === '15m' ? 15 : schedTiming === '60m' ? 60 : 30;
      const cronValue = schedTiming === 'daily18' ? '0 18 * * *' : schedCron.trim();
      await api.addSchedule({
        label: schedLabel.trim(),
        prompt: schedPrompt.trim(),
        kind: isCron ? 'cron' : 'once',
        cron: isCron ? cronValue : undefined,
        runAt: isCron ? undefined : new Date(Date.now() + minutesOffset * 60_000).toISOString(),
      });
      setSchedLabel('');
      setSchedPrompt('');
      onNotify('Timer Added', `Scheduled "${schedLabel.trim()}"`);
      await loadSchedules();
    } catch (err) {
      onNotify('Schedule Failed', err instanceof Error ? err.message : 'Could not add schedule');
    } finally {
      setBusy(false);
    }
  };

  const handleSaveConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await api.patchConfig({
        vncPassword: vncPassword || undefined,
        claude: {
          model: claudeModel || 'opus',
          provider: claudeProvider,
        },
        guardian: {
          watchFreePercent: Number(watchPct),
          warnFreePercent: Number(warnPct),
          actFreePercent: Number(actPct),
          protectFreePercent: Number(protectPct),
        },
      });
      onNotify('Settings Saved', 'Updated Claude model & Memory Guardian thresholds.');
    } catch (err) {
      onNotify('Save Failed', err instanceof Error ? err.message : 'Failed to save config');
    } finally {
      setBusy(false);
    }
  };

  const handleRegisterPasskey = async () => {
    try {
      const res = await api.registerPasskey();
      onNotify(
        'Face ID / Passkey',
        res.verified ? 'Registered on this device.' : 'Registration cancelled.',
      );
    } catch (err) {
      onNotify('Passkey Error', err instanceof Error ? err.message : 'Registration failed');
    }
  };

  const handleEnablePush = async () => {
    try {
      await api.subscribePush();
      onNotify('Push Enabled', 'Alerts active for waiting, finished, error, and memory events.');
    } catch (err) {
      onNotify('Push Unavailable', err instanceof Error ? err.message : 'Push setup failed');
    }
  };

  const handleQuitConfirmed = async () => {
    setBusy(true);
    try {
      await api.quitHost();
      setShowQuitConfirm(false);
      onNotify('Steward Stopping', 'Quit signal sent. Remote access is shutting down.');
    } catch (err) {
      setShowQuitConfirm(false);
      onNotify('Quit Failed', err instanceof Error ? err.message : 'Failed to quit host');
    } finally {
      setBusy(false);
    }
  };

  const handleSignOut = async () => {
    try {
      await api.logout();
      onLoggedOut();
    } catch (err) {
      onNotify('Sign Out Failed', err instanceof Error ? err.message : 'Could not sign out');
    }
  };

  const filteredAudit =
    auditFilter === 'all' ? auditEntries : auditEntries.filter((e) => e.actor === auditFilter);

  const memUsedPct = health ? Math.min(100, Math.max(0, Math.round(100 - health.memoryFreePercent))) : 0;
  const memBarColor =
    health?.memoryPressure === 'red'
      ? 'bg-rose-500'
      : health?.memoryPressure === 'yellow'
        ? 'bg-amber-400'
        : 'bg-emerald-500';
  const maxProcessRss = Math.max(1, ...(health?.topProcesses ?? []).map((p) => p.rssMb));

  const tabs: Array<{ id: SystemSubTab; label: string; icon: React.ReactNode }> = [
    { id: 'audit', label: 'Audit', icon: <ScrollText className="w-4 h-4" /> },
    { id: 'guardian', label: 'Memory', icon: <Activity className="w-4 h-4" /> },
    { id: 'evolution', label: 'Skills', icon: <Sparkles className="w-4 h-4" /> },
    { id: 'schedules', label: 'Timers', icon: <Clock className="w-4 h-4" /> },
    { id: 'settings', label: 'Settings', icon: <Settings className="w-4 h-4" /> },
  ];

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-[#f4f6f9] dark:bg-[#06080c]">
      {/* Horizontal Scrollable Pill Tabs */}
      <div className="shrink-0 px-4 pt-3 pb-2.5 border-b border-slate-200/90 bg-white/85 dark:border-white/[0.06] dark:bg-[#06080c]">
        <div className="flex items-center gap-2 overflow-x-auto no-scrollbar -mx-4 px-4">
          {tabs.map((t) => {
            const active = subTab === t.id;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => setSubTab(t.id)}
                className={`h-10 px-3.5 rounded-full text-[13px] font-semibold flex items-center gap-1.5 shrink-0 border transition ${
                  active
                    ? 'bg-emerald-50 border-emerald-400 text-emerald-800 dark:bg-emerald-500/18 dark:border-emerald-500/45 dark:text-emerald-200'
                    : 'bg-slate-100 border-slate-200/90 text-slate-600 active:bg-slate-200 dark:bg-[#0f131a] dark:border-white/[0.08] dark:text-slate-400 dark:active:bg-[#161b24]'
                }`}
              >
                {t.icon}
                <span>{t.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Scrollable Content Body */}
      <div className="flex-1 min-h-0 scroll-y-touch px-4 py-4 space-y-4">
        {/* AUDIT LOG */}
        {subTab === 'audit' && (
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-[17px] font-bold text-slate-950 dark:text-white">Audit Log</h3>
                <p className="text-[12px] text-slate-600 dark:text-slate-400">{filteredAudit.length} recorded actions</p>
              </div>
              <button
                type="button"
                onClick={onRefreshAudit}
                aria-label="Refresh audit log"
                className="w-11 h-11 rounded-xl bg-white border border-slate-200/90 active:bg-slate-100 text-slate-700 shadow-xs dark:bg-[#0f131a] dark:border-white/[0.08] dark:active:bg-[#161b24] dark:text-slate-200 dark:shadow-none flex items-center justify-center"
              >
                <RefreshCw className="w-5 h-5" />
              </button>
            </div>

            <div className="flex gap-2 overflow-x-auto no-scrollbar -mx-4 px-4">
              {['all', 'phone', 'agent', 'watchdog', 'evolution', 'host'].map((actor) => (
                <button
                  key={actor}
                  type="button"
                  onClick={() => setAuditFilter(actor)}
                  className={`h-9 px-3.5 rounded-full text-[13px] font-medium capitalize shrink-0 border transition ${
                    auditFilter === actor
                      ? 'bg-emerald-50 border-emerald-400 text-emerald-800 dark:bg-emerald-500/18 dark:border-emerald-500/45 dark:text-emerald-200'
                      : 'bg-white border-slate-200/90 text-slate-600 active:bg-slate-100 dark:bg-[#0f131a] dark:border-white/[0.08] dark:text-slate-400 dark:active:bg-[#161b24]'
                  }`}
                >
                  {actor}
                </button>
              ))}
            </div>

            {filteredAudit.length === 0 ? (
              <div className="rounded-2xl bg-white border border-slate-200/90 shadow-xs text-slate-600 dark:bg-[#0f131a] dark:border-white/[0.07] dark:shadow-none dark:text-slate-400 p-6 text-center text-[14px]">
                No actions logged for this filter yet.
              </div>
            ) : (
              <div className="space-y-2.5">
                {filteredAudit.map((e) => (
                  <div
                    key={e.id}
                    className="rounded-2xl bg-white border border-slate-200/90 shadow-xs dark:bg-[#0f131a] dark:border-white/[0.08] dark:shadow-none p-3.5 space-y-2"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <span className="text-[14px] font-semibold text-slate-950 dark:text-white">
                          {e.action.replace(/_/g, ' ')}
                        </span>
                        <span className="text-[12px] text-slate-500 ml-1.5 capitalize">· {e.actor}</span>
                      </div>
                      <span
                        className={`px-2 py-0.5 rounded-full text-[11px] font-semibold capitalize shrink-0 ${
                          e.outcome === 'ok'
                            ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/15 dark:text-emerald-300'
                            : e.outcome === 'blocked' || e.outcome === 'denied'
                              ? 'bg-amber-100 text-amber-900 dark:bg-amber-500/15 dark:text-amber-300'
                              : 'bg-rose-100 text-rose-800 dark:bg-rose-500/15 dark:text-rose-300'
                        }`}
                      >
                        {e.outcome}
                      </span>
                    </div>

                    <p className="text-[13px] text-slate-700 dark:text-slate-300 leading-relaxed break-words">{e.summary}</p>

                    {e.screenshots && (e.screenshots.beforeUrl || e.screenshots.afterUrl) && (
                      <div
                        className={`grid gap-2 pt-1 ${
                          e.screenshots.beforeUrl && e.screenshots.afterUrl ? 'grid-cols-2' : 'grid-cols-1'
                        }`}
                      >
                        {e.screenshots.beforeUrl && (
                          <button
                            type="button"
                            onClick={() => onPreviewImage(e.screenshots!.beforeUrl!, `${e.action} · Before`)}
                            className="text-left active:opacity-90"
                          >
                            <div className="text-[12px] text-slate-600 dark:text-slate-400 mb-1">Before</div>
                            <img
                              src={e.screenshots.beforeUrl}
                              alt="Before"
                              loading="lazy"
                              decoding="async"
                              className="rounded-lg border border-slate-200 dark:border-white/[0.1] w-full"
                            />
                          </button>
                        )}
                        {e.screenshots.afterUrl && (
                          <button
                            type="button"
                            onClick={() => onPreviewImage(e.screenshots!.afterUrl!, `${e.action} · After`)}
                            className="text-left active:opacity-90"
                          >
                            <div className="text-[12px] text-slate-600 dark:text-slate-400 mb-1">
                              {e.screenshots.beforeUrl ? 'After' : 'Screenshot'}
                            </div>
                            <img
                              src={e.screenshots.afterUrl}
                              alt={e.screenshots.beforeUrl ? 'After' : 'Screenshot'}
                              loading="lazy"
                              decoding="async"
                              className="rounded-lg border border-slate-200 dark:border-white/[0.1] w-full"
                            />
                          </button>
                        )}
                      </div>
                    )}

                    <div className="text-[12px] text-slate-500 tabular-nums">
                      {relativeTimeAgo(e.timestamp)} · {e.controlState}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* MEMORY GUARDIAN */}
        {subTab === 'guardian' && (
          <div className="space-y-4">
            <div className="rounded-2xl bg-white border border-slate-200/90 shadow-xs dark:bg-[#0f131a] dark:border-white/[0.08] dark:shadow-none p-4 space-y-4">
              <div className="flex items-center justify-between">
                <div>
                  <h3 className="text-[16px] font-semibold text-slate-950 dark:text-white">Memory Guardian</h3>
                  <p className="text-[12px] text-slate-600 dark:text-slate-400 mt-0.5">
                    {health ? `${Math.round((health.memoryTotalMb - health.memoryFreeMb) / 1024 * 10) / 10} GB used of ${Math.round(health.memoryTotalMb / 1024)} GB` : 'Waiting for telemetry…'}
                  </p>
                </div>
                <span
                  className={`px-2.5 py-1 rounded-full text-[12px] font-semibold uppercase ${
                    health?.guardianLevel === 'protect' || health?.guardianLevel === 'act'
                      ? 'bg-rose-100 text-rose-800 dark:bg-rose-500/15 dark:text-rose-300'
                      : health?.guardianLevel === 'warn' || health?.guardianLevel === 'watch'
                        ? 'bg-amber-100 text-amber-900 dark:bg-amber-500/15 dark:text-amber-300'
                        : 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/15 dark:text-emerald-300'
                  }`}
                >
                  {health?.guardianLevel ?? 'normal'}
                </span>
              </div>

              {/* Visual RAM Pressure Bar */}
              <div className="space-y-1.5">
                <div className="h-2.5 w-full rounded-full bg-slate-200/90 dark:bg-white/[0.07] overflow-hidden">
                  <div
                    className={`h-full rounded-full transition-all duration-500 ${memBarColor}`}
                    style={{ width: `${memUsedPct}%` }}
                  />
                </div>
                <div className="flex justify-between text-[12px] text-slate-600 dark:text-slate-400 tabular-nums">
                  <span>{memUsedPct}% Used</span>
                  <span>{health ? `${Math.round(health.memoryFreePercent)}% Free` : '—'}</span>
                </div>
              </div>

              <div className="grid grid-cols-3 gap-2">
                <div className="rounded-xl bg-slate-100 dark:bg-[#161b24] p-3 text-center">
                  <div className="text-[11px] text-slate-600 dark:text-slate-400">CPU</div>
                  <div className="text-[16px] font-bold text-slate-950 dark:text-white tabular-nums mt-0.5">
                    {health ? `${health.cpuPercent}%` : '—'}
                  </div>
                </div>
                <div className="rounded-xl bg-slate-100 dark:bg-[#161b24] p-3 text-center">
                  <div className="text-[11px] text-slate-600 dark:text-slate-400">Swap</div>
                  <div className="text-[16px] font-bold text-slate-950 dark:text-white tabular-nums mt-0.5">
                    {health ? `${health.swapUsedMb}M` : '—'}
                  </div>
                </div>
                <div className="rounded-xl bg-slate-100 dark:bg-[#161b24] p-3 text-center">
                  <div className="text-[11px] text-slate-600 dark:text-slate-400">Steward</div>
                  <div className="text-[16px] font-bold text-emerald-700 dark:text-emerald-300 tabular-nums mt-0.5">
                    {health ? `${health.stewardRssMb + health.watchdogRssMb}M` : '—'}
                  </div>
                </div>
              </div>
            </div>

            <div className="rounded-2xl bg-white border border-slate-200/90 shadow-xs dark:bg-[#0f131a] dark:border-white/[0.08] dark:shadow-none p-4 space-y-3">
              <div className="text-[14px] font-semibold text-slate-950 dark:text-white">Top Memory Processes</div>
              {(health?.topProcesses ?? []).length === 0 ? (
                <div className="text-[13px] text-slate-500 py-2">Waiting for watchdog telemetry…</div>
              ) : (
                <div className="space-y-3">
                  {health!.topProcesses.slice(0, 8).map((p) => {
                    const pct = Math.max(6, Math.round((p.rssMb / maxProcessRss) * 100));
                    return (
                      <div key={p.pid} className="space-y-1">
                        <div className="flex items-center justify-between gap-2 text-[13px]">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span className="text-slate-900 dark:text-slate-100 font-medium truncate">{p.name}</span>
                            {p.protected && (
                              <Shield className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" aria-label="Protected" />
                            )}
                          </div>
                          <span className="text-slate-700 dark:text-slate-300 font-medium tabular-nums shrink-0">
                            {Math.round(p.rssMb)} MB
                          </span>
                        </div>
                        <div className="h-1.5 w-full rounded-full bg-slate-200/90 dark:bg-white/[0.06] overflow-hidden">
                          <div
                            className={`h-full rounded-full ${p.protected ? 'bg-emerald-600/80 dark:bg-emerald-500/70' : 'bg-sky-500/80 dark:bg-sky-400/70'}`}
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        )}

        {/* SKILLS & SELF-EVOLUTION */}
        {subTab === 'evolution' && (
          <div className="space-y-3.5">
            <div className="flex items-center justify-between gap-2">
              <div>
                <h3 className="text-[17px] font-bold text-slate-950 dark:text-white">Skills</h3>
                <p className="text-[12px] text-slate-600 dark:text-slate-400">{skills.length} learned workflows</p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setShowRollbackConfirm(true)}
                  disabled={busy}
                  className="h-11 px-3 rounded-xl bg-white border border-slate-200/90 active:bg-slate-100 text-slate-800 shadow-xs dark:bg-[#161b24] dark:border-white/[0.08] dark:active:bg-[#1e2532] dark:text-slate-200 dark:shadow-none text-[13px] font-medium flex items-center gap-1.5 disabled:opacity-50"
                >
                  <RotateCcw className="w-4 h-4" />
                  <span>Rollback</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleRunReview()}
                  disabled={busy}
                  className="h-11 px-3.5 rounded-xl bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:active:bg-emerald-400 dark:text-slate-950 font-semibold text-[13px] disabled:opacity-50"
                >
                  {busy ? 'Reviewing…' : 'Run Review'}
                </button>
              </div>
            </div>

            {skills.length === 0 ? (
              <div className="rounded-2xl bg-white border border-slate-200/90 shadow-xs text-slate-600 dark:bg-[#0f131a] dark:border-white/[0.08] dark:shadow-none dark:text-slate-400 p-5 text-[14px] leading-relaxed">
                Steward reviews your last 7 days of activity every 3 days and turns repeated tasks into reusable skills here.
              </div>
            ) : (
              <div className="space-y-2.5">
                {skills.map((s) => (
                  <div
                    key={s.name}
                    className="rounded-2xl bg-white border border-slate-200/90 shadow-xs dark:bg-[#0f131a] dark:border-white/[0.08] dark:shadow-none p-4 space-y-2.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[15px] font-semibold text-slate-950 dark:text-white truncate">{s.name}</span>
                      <span
                        className={`px-2.5 py-0.5 rounded-full text-[11px] font-semibold shrink-0 ${
                          s.status === 'active'
                            ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/15 dark:text-emerald-300'
                            : s.status === 'pending_review'
                              ? 'bg-amber-100 text-amber-900 dark:bg-amber-500/15 dark:text-amber-300'
                              : 'bg-slate-200/80 text-slate-600 dark:bg-white/[0.06] dark:text-slate-400'
                        }`}
                      >
                        {s.status.replace(/_/g, ' ')}
                      </span>
                    </div>
                    <p className="text-[13px] text-slate-600 dark:text-slate-400 leading-relaxed">{s.description}</p>
                    {s.status === 'pending_review' && (
                      <div className="grid grid-cols-2 gap-2 pt-1">
                        <button
                          type="button"
                          onClick={() => void api.setSkillStatus(s.name, 'disabled').then(loadEvolution)}
                          className="h-11 rounded-xl bg-slate-100 active:bg-slate-200 text-slate-800 dark:bg-white/[0.07] dark:active:bg-white/[0.12] dark:text-slate-200 font-semibold text-[14px]"
                        >
                          Disable
                        </button>
                        <button
                          type="button"
                          onClick={() => void api.setSkillStatus(s.name, 'active').then(loadEvolution)}
                          className="h-11 rounded-xl bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:active:bg-emerald-400 dark:text-slate-950 font-semibold text-[14px]"
                        >
                          Approve Skill
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}

            {/* Collapsible Memory & Review Cards */}
            <div className="rounded-2xl bg-white border border-slate-200/90 shadow-xs divide-y divide-slate-200/80 dark:bg-[#0f131a] dark:border-white/[0.08] dark:shadow-none dark:divide-white/[0.07] overflow-hidden">
              {[
                { key: 'working' as const, label: 'Working Memory (24h)', body: memory.working || '(empty)' },
                { key: 'projects' as const, label: 'Known Projects', body: memory.projects || '(empty)' },
                ...(reviews.length > 0
                  ? [{ key: 'review' as const, label: 'Latest Review Report', body: reviews[0].content }]
                  : []),
              ].map((sec) => {
                const open = expandedMemory === sec.key;
                return (
                  <div key={sec.key}>
                    <button
                      type="button"
                      onClick={() => setExpandedMemory(open ? null : sec.key)}
                      className="w-full min-h-[50px] px-4 py-3 flex items-center justify-between text-left active:bg-slate-50 dark:active:bg-white/[0.04]"
                    >
                      <span className="text-[14px] font-semibold text-slate-900 dark:text-slate-200">{sec.label}</span>
                      {open ? (
                        <ChevronDown className="w-4 h-4 text-slate-500 dark:text-slate-400" />
                      ) : (
                        <ChevronRight className="w-4 h-4 text-slate-400 dark:text-slate-500" />
                      )}
                    </button>
                    {open && (
                      <pre className="px-4 pb-4 text-[12px] text-slate-700 dark:text-slate-300 whitespace-pre-wrap max-h-56 overflow-y-auto leading-relaxed">
                        {sec.body}
                      </pre>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* TIMERS & SCHEDULES */}
        {subTab === 'schedules' && (
          <div className="space-y-4">
            <form
              onSubmit={handleAddSchedule}
              className="rounded-2xl bg-white border border-slate-200/90 shadow-xs dark:bg-[#0f131a] dark:border-white/[0.08] dark:shadow-none p-4 space-y-3.5"
            >
              <div className="text-[16px] font-semibold text-slate-950 dark:text-white">New Reminder or Check</div>

              <input
                type="text"
                value={schedLabel}
                onChange={(e) => setSchedLabel(e.target.value)}
                placeholder="Label (e.g. Check Codex run)"
                className="w-full h-12 rounded-xl bg-slate-50 border border-slate-300 px-3.5 text-[16px] text-slate-950 placeholder:text-slate-400 focus:outline-none focus:border-emerald-600 dark:bg-[#06080c] dark:border-white/[0.12] dark:text-white dark:placeholder:text-slate-500 dark:focus:border-emerald-500"
                required
              />

              <input
                type="text"
                value={schedPrompt}
                onChange={(e) => setSchedPrompt(e.target.value)}
                placeholder="What should Steward do?"
                className="w-full h-12 rounded-xl bg-slate-50 border border-slate-300 px-3.5 text-[16px] text-slate-950 placeholder:text-slate-400 focus:outline-none focus:border-emerald-600 dark:bg-[#06080c] dark:border-white/[0.12] dark:text-white dark:placeholder:text-slate-500 dark:focus:border-emerald-500"
                required
              />

              <div>
                <div className="text-[12px] font-medium text-slate-600 dark:text-slate-400 mb-2">When</div>
                <div className="flex flex-wrap gap-2">
                  {(
                    [
                      { id: '15m', label: 'In 15m' },
                      { id: '30m', label: 'In 30m' },
                      { id: '60m', label: 'In 1 hr' },
                      { id: 'daily18', label: 'Daily 6 PM' },
                      { id: 'cron', label: 'Custom Cron' },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setSchedTiming(opt.id)}
                      className={`h-9 px-3 rounded-xl text-[13px] font-medium border transition ${
                        schedTiming === opt.id
                          ? 'bg-emerald-50 border-emerald-400 text-emerald-800 dark:bg-emerald-500/20 dark:border-emerald-500/45 dark:text-emerald-200'
                          : 'bg-slate-100 border-slate-200 text-slate-700 dark:bg-[#161b24] dark:border-white/[0.08] dark:text-slate-300'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              {schedTiming === 'cron' && (
                <input
                  type="text"
                  value={schedCron}
                  onChange={(e) => setSchedCron(e.target.value)}
                  placeholder="Cron expression (e.g. */30 * * * *)"
                  className="w-full h-12 rounded-xl bg-slate-50 border border-slate-300 px-3.5 text-[16px] font-mono text-slate-950 placeholder:text-slate-400 focus:outline-none focus:border-emerald-600 dark:bg-[#06080c] dark:border-white/[0.12] dark:text-white dark:placeholder:text-slate-500 dark:focus:border-emerald-500"
                  required
                />
              )}

              <button
                type="submit"
                disabled={busy}
                className="w-full h-12 rounded-2xl bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:active:bg-emerald-400 dark:text-slate-950 font-semibold text-[15px] disabled:opacity-50"
              >
                Add Reminder
              </button>
            </form>

            {schedules.length === 0 ? (
              <div className="rounded-2xl bg-white border border-slate-200/90 shadow-xs text-slate-600 dark:bg-[#0f131a] dark:border-white/[0.07] dark:shadow-none dark:text-slate-400 p-5 text-center text-[14px]">
                No scheduled reminders yet.
              </div>
            ) : (
              <div className="space-y-2.5">
                {schedules.map((s) => (
                  <div
                    key={s.id}
                    className={`rounded-2xl border shadow-xs dark:shadow-none p-3.5 flex items-center justify-between gap-2.5 ${
                      s.enabled
                        ? 'bg-white border-slate-200/90 dark:bg-[#0f131a] dark:border-white/[0.08]'
                        : 'bg-slate-50 border-slate-200/70 dark:bg-[#0c1017] dark:border-white/[0.05] opacity-80'
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <div className="text-[15px] font-semibold text-slate-950 dark:text-white truncate">{s.label}</div>
                        {!s.enabled && (
                          <span className="px-1.5 py-0.5 rounded-md bg-slate-200 text-slate-600 dark:bg-white/[0.08] dark:text-slate-400 text-[11px] font-semibold shrink-0">
                            Paused
                          </span>
                        )}
                      </div>
                      <div className="text-[13px] text-slate-700 dark:text-slate-300 truncate mt-0.5">{s.prompt}</div>
                      <div className="text-[12px] text-slate-500 mt-1 flex items-center gap-2 flex-wrap">
                        <span>
                          {s.kind === 'cron'
                            ? `Cron: ${s.cron}`
                            : `Once · ${s.runAt ? new Date(s.runAt).toLocaleString() : 'pending'}`}
                        </span>
                        {s.enabled && (s.nextRunAt || s.runAt) && (
                          <span className="text-emerald-700 dark:text-emerald-300 font-medium tabular-nums">
                            · {relativeTimeUntil(s.nextRunAt || s.runAt)}
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() =>
                          void api
                            .runScheduleNow(s.id)
                            .then(() => {
                              onNotify('Schedule Ran', `Executed "${s.label}"`);
                              return loadSchedules();
                            })
                            .catch((err) => onNotify('Error', err instanceof Error ? err.message : 'Failed to run'))
                        }
                        aria-label={`Run ${s.label} now`}
                        className="w-11 h-11 rounded-xl bg-slate-100 active:bg-slate-200 text-slate-700 dark:bg-white/[0.06] dark:active:bg-white/[0.12] dark:text-slate-200 flex items-center justify-center"
                      >
                        <RefreshCw className="w-4 h-4" />
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          void api
                            .updateSchedule(s.id, { enabled: !s.enabled })
                            .then(loadSchedules)
                            .catch((err) => onNotify('Error', err instanceof Error ? err.message : 'Failed to update'))
                        }
                        aria-label={s.enabled ? `Pause ${s.label}` : `Resume ${s.label}`}
                        className="w-11 h-11 rounded-xl bg-slate-100 active:bg-slate-200 text-slate-700 dark:bg-white/[0.06] dark:active:bg-white/[0.12] dark:text-slate-200 flex items-center justify-center"
                      >
                        {s.enabled ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />}
                      </button>
                      <button
                        type="button"
                        onClick={() => void api.deleteSchedule(s.id).then(loadSchedules)}
                        aria-label={`Delete ${s.label}`}
                        className="w-11 h-11 rounded-xl bg-rose-50 active:bg-rose-100 text-rose-600 dark:bg-rose-500/12 dark:active:bg-rose-500/25 dark:text-rose-300 flex items-center justify-center"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* SETTINGS */}
        {subTab === 'settings' && (
          <div className="space-y-4">
            {/* Appearance / Theme Preference */}
            <ThemeSegmentedControl />

            {/* Phone Security & Alerts */}
            <div className="rounded-2xl bg-white border border-slate-200/90 shadow-xs divide-y divide-slate-200/80 dark:bg-[#0f131a] dark:border-white/[0.08] dark:shadow-none dark:divide-white/[0.07] overflow-hidden">
              <button
                type="button"
                onClick={() => void handleRegisterPasskey()}
                className="w-full min-h-[64px] px-4 py-3.5 flex items-center justify-between gap-3 text-left active:bg-slate-50 dark:active:bg-white/[0.04]"
              >
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-10 h-10 rounded-xl bg-emerald-50 text-emerald-700 dark:bg-emerald-500/12 dark:text-emerald-400 flex items-center justify-center shrink-0">
                    <Fingerprint className="w-5 h-5" />
                  </div>
                  <div className="min-w-0">
                    <div className="text-[15px] font-semibold text-slate-950 dark:text-white">Face ID / Passkey</div>
                    <div className="text-[12px] text-slate-600 dark:text-slate-400">One-tap biometric unlock on this phone</div>
                  </div>
                </div>
                <ChevronRight className="w-5 h-5 text-slate-400 dark:text-slate-600 shrink-0" />
              </button>

              <button
                type="button"
                onClick={() => void handleEnablePush()}
                className="w-full min-h-[64px] px-4 py-3.5 flex items-center justify-between gap-3 text-left active:bg-slate-50 dark:active:bg-white/[0.04]"
              >
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-10 h-10 rounded-xl bg-sky-50 text-sky-700 dark:bg-sky-500/12 dark:text-sky-400 flex items-center justify-center shrink-0">
                    <Bell className="w-5 h-5" />
                  </div>
                  <div className="min-w-0">
                    <div className="text-[15px] font-semibold text-slate-950 dark:text-white">Push Notifications</div>
                    <div className="text-[12px] text-slate-600 dark:text-slate-400">Waiting, finished, error & memory alerts</div>
                  </div>
                </div>
                <ChevronRight className="w-5 h-5 text-slate-400 dark:text-slate-600 shrink-0" />
              </button>
            </div>

            {/* Host Brain & Guardian Config */}
            <form
              onSubmit={handleSaveConfig}
              className="rounded-2xl bg-white border border-slate-200/90 shadow-xs dark:bg-[#0f131a] dark:border-white/[0.08] dark:shadow-none p-4 space-y-4"
            >
              <div className="text-[15px] font-semibold text-slate-950 dark:text-white">Host Agent & Screen</div>

              <div>
                <label className="block text-[12px] font-medium text-slate-600 dark:text-slate-400 mb-1.5">
                  Default Claude Model
                </label>
                <select
                  value={claudeModel}
                  onChange={(e) => setClaudeModel(e.target.value)}
                  className="w-full h-12 rounded-xl bg-slate-50 border border-slate-300 px-3.5 text-[16px] text-slate-950 focus:outline-none focus:border-emerald-600 dark:bg-[#06080c] dark:border-white/[0.12] dark:text-white dark:focus:border-emerald-500"
                >
                  <option value="opus">Claude Opus (Default)</option>
                  <option value="sonnet">Claude Sonnet</option>
                  <option value="haiku">Claude Haiku</option>
                </select>
              </div>

              <div>
                <label className="block text-[12px] font-medium text-slate-600 dark:text-slate-400 mb-1.5">
                  VNC Screen Sharing Password (optional)
                </label>
                <div className="relative">
                  <input
                    type={showVncPass ? 'text' : 'password'}
                    value={vncPassword}
                    onChange={(e) => setVncPassword(e.target.value)}
                    placeholder="Blank if passwordless local VNC"
                    className="w-full h-12 rounded-xl bg-slate-50 border border-slate-300 pl-3.5 pr-12 text-[16px] text-slate-950 placeholder:text-slate-400 focus:outline-none focus:border-emerald-600 dark:bg-[#06080c] dark:border-white/[0.12] dark:text-white dark:placeholder:text-slate-500 dark:focus:border-emerald-500"
                  />
                  <button
                    type="button"
                    onClick={() => setShowVncPass((v) => !v)}
                    aria-label={showVncPass ? 'Hide password' : 'Show password'}
                    className="absolute right-0.5 top-1/2 -translate-y-1/2 w-11 h-11 flex items-center justify-center text-slate-500 dark:text-slate-400"
                  >
                    {showVncPass ? <EyeOff className="w-5 h-5" /> : <Eye className="w-5 h-5" />}
                  </button>
                </div>
              </div>

              <div>
                <div className="text-[12px] font-medium text-slate-600 dark:text-slate-400 mb-2">
                  Memory Guardian Free RAM % Thresholds
                </div>
                <div className="grid grid-cols-2 gap-2.5">
                  {[
                    { label: 'Watch %', val: watchPct, set: setWatchPct },
                    { label: 'Warn %', val: warnPct, set: setWarnPct },
                    { label: 'Act %', val: actPct, set: setActPct },
                    { label: 'Protect %', val: protectPct, set: setProtectPct },
                  ].map((item) => (
                    <div key={item.label} className="rounded-xl bg-slate-100 dark:bg-[#161b24] p-2.5">
                      <label className="block text-[11px] text-slate-600 dark:text-slate-400 mb-1">{item.label}</label>
                      <input
                        type="number"
                        inputMode="numeric"
                        min={1}
                        max={80}
                        value={item.val}
                        onChange={(e) => item.set(Number(e.target.value))}
                        className="w-full h-10 rounded-lg bg-white border border-slate-300 px-3 text-[16px] text-slate-950 dark:bg-[#06080c] dark:border-white/[0.1] dark:text-white tabular-nums"
                      />
                    </div>
                  ))}
                </div>
              </div>

              <button
                type="submit"
                disabled={busy}
                className="w-full h-12 rounded-2xl bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:active:bg-emerald-400 dark:text-slate-950 font-semibold text-[15px] flex items-center justify-center gap-2 disabled:opacity-50"
              >
                <Save className="w-4 h-4" />
                <span>Save Settings</span>
              </button>
            </form>

            {/* Mac Activity Auto-Yield */}
            <div className="rounded-2xl bg-white border border-slate-200/90 shadow-xs dark:bg-[#0f131a] dark:border-white/[0.08] dark:shadow-none p-4 space-y-2.5">
              <div className="space-y-1">
                <div className="text-[14px] font-semibold text-slate-950 dark:text-white">
                  Auto-Detect Mac Keyboard/Mouse
                </div>
                <div className="text-[12px] leading-relaxed text-slate-500 dark:text-slate-400">
                  Automatically yield control when physical input is detected on your Mac. Turn off to switch control
                  only when you tap Take Back or hand off.
                </div>
              </div>
              <div className="grid grid-cols-2 gap-2">
                {([
                  { value: true, label: 'Auto (On)' },
                  { value: false, label: 'Manual Only' },
                ] as const).map((opt) => (
                  <button
                    key={String(opt.value)}
                    type="button"
                    onClick={() => {
                      setAutoYieldOnHumanInput(opt.value);
                      void api
                        .patchConfig({ autoYieldOnHumanInput: opt.value })
                        .then(() =>
                          onNotify(
                            'Control Handoff',
                            opt.value
                              ? 'Steward will auto-yield on physical Mac input.'
                              : 'Auto-detection off — control only changes manually.',
                          ),
                        );
                    }}
                    className={`h-11 rounded-xl text-[14px] font-semibold border transition active:scale-[0.98] ${
                      autoYieldOnHumanInput === opt.value
                        ? 'bg-emerald-50 border-emerald-400 text-emerald-800 dark:bg-emerald-500/20 dark:border-emerald-500/50 dark:text-emerald-200'
                        : 'bg-slate-100 border-slate-200 text-slate-600 dark:bg-[#161b24] dark:border-white/[0.08] dark:text-slate-400'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Startup State */}
            <div className="rounded-2xl bg-white border border-slate-200/90 shadow-xs dark:bg-[#0f131a] dark:border-white/[0.08] dark:shadow-none p-4 space-y-2.5">
              <div className="text-[14px] font-semibold text-slate-950 dark:text-white">Startup State After Reboot</div>
              <div className="grid grid-cols-2 gap-2">
                {(['paused', 'active'] as const).map((st) => (
                  <button
                    key={st}
                    type="button"
                    onClick={() => {
                      setStartupState(st);
                      void api
                        .patchConfig({ startupState: st })
                        .then(() => onNotify('Startup State', `Steward will start ${st} after reboot.`));
                    }}
                    className={`h-11 rounded-xl text-[14px] font-semibold border capitalize transition ${
                      startupState === st
                        ? 'bg-emerald-50 border-emerald-400 text-emerald-800 dark:bg-emerald-500/20 dark:border-emerald-500/50 dark:text-emerald-200'
                        : 'bg-slate-100 border-slate-200 text-slate-600 dark:bg-[#161b24] dark:border-white/[0.08] dark:text-slate-400'
                    }`}
                  >
                    {st}
                  </button>
                ))}
              </div>
            </div>

            {/* Session & Danger Zone */}
            <div className="space-y-2.5 pt-1">
              <button
                type="button"
                onClick={() => void handleSignOut()}
                className="w-full h-12 rounded-2xl bg-white border border-slate-200/90 shadow-xs active:bg-slate-100 text-slate-800 dark:bg-[#0f131a] dark:border-white/[0.08] dark:shadow-none dark:active:bg-[#161b24] dark:text-slate-200 px-4 flex items-center justify-center gap-2 text-[15px] font-medium"
              >
                <LogOut className="w-4 h-4 text-slate-500 dark:text-slate-400" />
                <span>Sign Out on This Phone</span>
              </button>

              <button
                type="button"
                onClick={() => setShowQuitConfirm(true)}
                className="w-full min-h-[60px] rounded-2xl bg-rose-50 border border-rose-300 active:bg-rose-100 dark:bg-rose-950/35 dark:border-rose-500/35 dark:active:bg-rose-950/55 px-4 py-3 flex items-center gap-3 text-left"
              >
                <div className="w-10 h-10 rounded-xl bg-rose-100 text-rose-600 dark:bg-rose-500/15 dark:text-rose-400 flex items-center justify-center shrink-0">
                  <Power className="w-5 h-5" />
                </div>
                <div className="min-w-0">
                  <div className="text-[15px] font-semibold text-rose-900 dark:text-rose-200">Quit Steward Host</div>
                  <div className="text-[12px] text-rose-700 dark:text-rose-300/80">Kill switch · immediately cuts all remote access</div>
                </div>
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Mobile Confirmation Sheets */}
      <ConfirmSheet
        open={showRollbackConfirm}
        onClose={() => setShowRollbackConfirm(false)}
        onConfirm={() => void handleRollbackConfirmed()}
        title="Roll Back Last Review?"
        description="This reverts Steward's ~/.steward skills and memory folder to the previous git commit."
        confirmLabel="Roll Back ~/.steward"
        destructive
        busy={busy}
      />

      <ConfirmSheet
        open={showQuitConfirm}
        onClose={() => setShowQuitConfirm(false)}
        onConfirm={() => void handleQuitConfirmed()}
        title="Quit Steward Host?"
        description="All remote access to your Mac will end immediately. You will need to reopen Steward on your Mac to reconnect."
        confirmLabel="Quit Steward Now"
        destructive
        busy={busy}
      />
    </div>
  );
};
