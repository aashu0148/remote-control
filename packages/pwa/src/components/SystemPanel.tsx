import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  Battery,
  Bell,
  Check,
  ChevronDown,
  ChevronRight,
  Download,
  Eye,
  EyeOff,
  Fingerprint,
  Info,
  Loader2,
  LogOut,
  Mic,
  Moon,
  Plug,
  Power,
  RefreshCw,
  RotateCcw,
  Save,
  ScrollText,
  Settings,
  Shield,
  Sparkles,
  Sun,
  Trash2,
  X,
} from 'lucide-react';
import { api, formatPasskeyError, relativeTimeAgo } from '../api';
import {
  getDisplayableTunnelLatency,
  getLatencyBottleneckLabel,
  getLatencyToneClass,
} from '../latency';
import {
  type AuditActorFilter,
  type SkillsMemorySection,
  useAppRoute,
  useRouter,
} from '../router';
import { useTheme } from '../theme';
import type {
  AuditEntry,
  ControlStatus,
  HostHealth,
  KeepAwakeStatus,
  KeepAwakeWhen,
  PasskeyListResponse,
  PasskeySummary,
  SkillMetadata,
  SttModelEntry,
  SttStatus,
  TunnelLatency,
} from '../types';
import { ConfirmSheet } from './BottomSheet';
import { ThemeSheet } from './ThemeControl';

export type HostDrilldown = null | 'processes' | 'audit' | 'skills' | 'security' | 'config' | 'voice';

interface Props {
  drilldown: HostDrilldown;
  onChangeDrilldown: (next: HostDrilldown) => void;
  health: HostHealth | null;
  control: ControlStatus | null;
  keepAwake?: KeepAwakeStatus | null;
  tunnelLatency?: TunnelLatency | null;
  stt?: SttStatus | null;
  onSttChanged?: (next: SttStatus) => void;
  connected: boolean;
  auditEntries: AuditEntry[];
  onRefreshAudit: () => void;
  onPreviewImage: (url: string, caption: string) => void;
  onNotify: (title: string, body: string) => void;
  onLoggedOut: () => void;
}

const MODEL_LABELS: Record<string, string> = {
  opus: 'Claude Opus',
  sonnet: 'Claude Sonnet',
  haiku: 'Claude Haiku',
};

export const SystemPanel: React.FC<Props> = React.memo(({
  drilldown,
  onChangeDrilldown,
  health,
  control,
  keepAwake,
  tunnelLatency,
  stt,
  onSttChanged,
  connected,
  auditEntries,
  onRefreshAudit,
  onPreviewImage,
  onNotify,
  onLoggedOut,
}) => {
  const { preference, resolved } = useTheme();
  const router = useRouter();
  const route = useAppRoute();
  const hostRoute = route.page.kind === 'host' ? route.page : null;
  const auditFilter: AuditActorFilter = hostRoute?.auditFilter ?? 'all';
  const expandedMemory: SkillsMemorySection = hostRoute?.expandedMemory ?? null;
  const showThemeSheet = route.sheet?.kind === 'theme';
  const showRollbackConfirm = route.sheet?.kind === 'rollback-review';
  const showQuitConfirm = route.sheet?.kind === 'quit-host';
  const deletePasskeyId = route.sheet?.kind === 'delete-passkey' ? route.sheet.passkeyId ?? null : null;
  const deleteSttModelId = route.sheet?.kind === 'delete-stt-model' ? route.sheet.modelId ?? null : null;

  const [skills, setSkills] = useState<SkillMetadata[]>([]);
  const [reviews, setReviews] = useState<Array<{ filename: string; content: string; createdAt: string }>>([]);
  const [memory, setMemory] = useState<{ working: string; projects: string }>({ working: '', projects: '' });

  const [claudeModel, setClaudeModel] = useState('opus');
  const [claudeProvider, setClaudeProvider] = useState<'anthropic' | 'bedrock' | 'vertex' | 'custom'>('anthropic');
  const [vncPassword, setVncPassword] = useState('');
  const [showVncPass, setShowVncPass] = useState(false);
  const [watchPct, setWatchPct] = useState(15);
  const [warnPct, setWarnPct] = useState(8);
  const [actPct, setActPct] = useState(5);
  const [protectPct, setProtectPct] = useState(3);
  const [startupState, setStartupState] = useState<'paused' | 'active'>(control?.startupState ?? 'paused');
  const [keepAwakeEnabled, setKeepAwakeEnabled] = useState<boolean>(keepAwake?.enabled ?? true);
  const [keepAwakeWhen, setKeepAwakeWhen] = useState<KeepAwakeWhen>(keepAwake?.when ?? 'tunnel');
  const [keepAwakeAllowLidClosed, setKeepAwakeAllowLidClosed] = useState<boolean>(keepAwake?.allowLidClosed ?? true);
  const [keepAwakeMinBattery, setKeepAwakeMinBattery] = useState<number>(keepAwake?.minBatteryPercent ?? 10);
  const [keepAwakeThermalLidClosed, setKeepAwakeThermalLidClosed] = useState<boolean>(true);

  const [busy, setBusy] = useState(false);
  const [passkeyInfo, setPasskeyInfo] = useState<PasskeyListResponse | null>(null);
  const [sttBusy, setSttBusy] = useState(false);

  const passkeyToDelete: PasskeySummary | null = useMemo(() => {
    if (!deletePasskeyId || !passkeyInfo) return null;
    return passkeyInfo.passkeys.find((p) => p.id === deletePasskeyId) ?? null;
  }, [deletePasskeyId, passkeyInfo]);

  const sttModelToDelete: SttModelEntry | null = useMemo(() => {
    if (!deleteSttModelId || !stt) return null;
    const found = stt.models.find((m) => m.id === deleteSttModelId) ?? null;
    return found && found.installed && found.canDelete ? found : null;
  }, [deleteSttModelId, stt]);

  useEffect(() => {
    if (deletePasskeyId && passkeyInfo && !passkeyToDelete) {
      router.closeSheet({ replace: true });
    }
  }, [deletePasskeyId, passkeyInfo, passkeyToDelete, router]);

  useEffect(() => {
    if (deleteSttModelId && stt && !sttModelToDelete) {
      router.closeSheet({ replace: true });
    }
  }, [deleteSttModelId, stt, sttModelToDelete, router]);

  const onRefreshAuditRef = useRef(onRefreshAudit);
  onRefreshAuditRef.current = onRefreshAudit;
  const drilldownRef = useRef(drilldown);
  drilldownRef.current = drilldown;

  useEffect(() => {
    if (control?.startupState) setStartupState(control.startupState);
  }, [control?.startupState]);

  // Keep live updates from overwriting unsaved settings.
  useEffect(() => {
    if (drilldownRef.current === 'config') return;
    if (typeof keepAwake?.enabled === 'boolean') setKeepAwakeEnabled(keepAwake.enabled);
    if (keepAwake?.when) setKeepAwakeWhen(keepAwake.when);
    if (typeof keepAwake?.allowLidClosed === 'boolean') setKeepAwakeAllowLidClosed(keepAwake.allowLidClosed);
    if (typeof keepAwake?.minBatteryPercent === 'number') setKeepAwakeMinBattery(keepAwake.minBatteryPercent);
  }, [keepAwake?.enabled, keepAwake?.when, keepAwake?.allowLidClosed, keepAwake?.minBatteryPercent]);

  const loadEvolution = async () => {
    try {
      const res = await api.getEvolution();
      setSkills(res.skills);
      setReviews(res.reviews);
      setMemory(res.memory);
    } catch {
      // ignore transient load errors on overview prefetch
    }
  };

  const loadConfig = async () => {
    try {
      const cfg = (await api.getConfig()) as {
        vncPassword?: string;
        startupState?: 'paused' | 'active';
        keepAwake?: {
          enabled?: boolean;
          when?: KeepAwakeWhen;
          allowLidClosed?: boolean;
          minBatteryPercent?: number;
          releaseOnThermalSeriousLidClosed?: boolean;
        };
        claude?: { model?: string; provider?: 'anthropic' | 'bedrock' | 'vertex' | 'custom' };
        guardian?: { watchFreePercent?: number; warnFreePercent?: number; actFreePercent?: number; protectFreePercent?: number };
      };
      setVncPassword(cfg.vncPassword ?? '');
      if (cfg.startupState) setStartupState(cfg.startupState);
      if (cfg.keepAwake) {
        if (typeof cfg.keepAwake.enabled === 'boolean') setKeepAwakeEnabled(cfg.keepAwake.enabled);
        if (cfg.keepAwake.when) setKeepAwakeWhen(cfg.keepAwake.when);
        if (typeof cfg.keepAwake.allowLidClosed === 'boolean') setKeepAwakeAllowLidClosed(cfg.keepAwake.allowLidClosed);
        if (typeof cfg.keepAwake.minBatteryPercent === 'number') setKeepAwakeMinBattery(cfg.keepAwake.minBatteryPercent);
        if (typeof cfg.keepAwake.releaseOnThermalSeriousLidClosed === 'boolean') {
          setKeepAwakeThermalLidClosed(cfg.keepAwake.releaseOnThermalSeriousLidClosed);
        }
      }
      if (cfg.claude?.model) setClaudeModel(cfg.claude.model);
      if (cfg.claude?.provider) setClaudeProvider(cfg.claude.provider);
      if (cfg.guardian) {
        if (cfg.guardian.watchFreePercent !== undefined) setWatchPct(cfg.guardian.watchFreePercent);
        if (cfg.guardian.warnFreePercent !== undefined) setWarnPct(cfg.guardian.warnFreePercent);
        if (cfg.guardian.actFreePercent !== undefined) setActPct(cfg.guardian.actFreePercent);
        if (cfg.guardian.protectFreePercent !== undefined) setProtectPct(cfg.guardian.protectFreePercent);
      }
    } catch {
      // ignore transient load errors
    }
  };

  const loadPasskeys = async () => {
    try {
      const res = await api.listPasskeys();
      setPasskeyInfo(res);
    } catch {
      // ignore transient load errors
    }
  };

  useEffect(() => {
    onRefreshAuditRef.current();
    void loadEvolution();
    void loadConfig();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (drilldown === 'audit') onRefreshAuditRef.current();
    if (drilldown === 'skills') void loadEvolution();
    if (drilldown === 'config') void loadConfig();
    if (drilldown === 'security') void loadPasskeys();
  }, [drilldown]);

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
      router.closeSheet();
      onNotify('Rolled Back', res.message);
      await loadEvolution();
    } catch (err) {
      router.closeSheet();
      onNotify('Rollback Failed', err instanceof Error ? err.message : 'Could not roll back');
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
        keepAwake: {
          enabled: keepAwakeEnabled,
          when: keepAwakeWhen,
          allowLidClosed: keepAwakeAllowLidClosed,
          minBatteryPercent: Math.max(5, Math.min(50, Number(keepAwakeMinBattery) || 10)),
          releaseOnThermalSeriousLidClosed: keepAwakeThermalLidClosed,
        },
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
      onNotify('Settings Saved', 'Updated model, keep-awake, and memory settings.');
    } catch (err) {
      onNotify('Save Failed', err instanceof Error ? err.message : 'Failed to save settings');
    } finally {
      setBusy(false);
    }
  };

  const handleRegisterPasskey = async () => {
    setBusy(true);
    try {
      const res = await api.registerPasskey();
      if (res.verified) {
        onNotify(
          'Face ID / Passkey',
          res.rpId ? `Saved for ${res.rpId}.` : 'Registered on this device.',
        );
        await loadPasskeys();
      } else {
        onNotify('Face ID / Passkey', 'Registration cancelled.');
      }
    } catch (err) {
      onNotify('Passkey Error', formatPasskeyError(err, 'register', passkeyInfo?.currentRpId));
    } finally {
      setBusy(false);
    }
  };

  const handleDeletePasskeyConfirmed = async () => {
    if (!passkeyToDelete) return;
    setBusy(true);
    try {
      await api.deletePasskey(passkeyToDelete.id);
      router.closeSheet();
      onNotify('Passkey Removed', 'Removed from Steward host.');
      await loadPasskeys();
    } catch (err) {
      router.closeSheet();
      onNotify('Remove Failed', err instanceof Error ? err.message : 'Could not remove passkey');
    } finally {
      setBusy(false);
    }
  };

  const handleEnablePush = async () => {
    try {
      await api.subscribePush();
      onNotify('Push Enabled', 'Alerts active for decisions, completions, errors, and memory.');
    } catch (err) {
      onNotify('Push Unavailable', err instanceof Error ? err.message : 'Push setup failed');
    }
  };

  const handleQuitConfirmed = async () => {
    setBusy(true);
    try {
      await api.quitHost();
      router.closeSheet();
      onNotify('Steward Stopping', 'Quit signal sent. Remote access is shutting down.');
    } catch (err) {
      router.closeSheet();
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

  const toggleStartupActive = () => {
    const next = startupState === 'active' ? 'paused' : 'active';
    setStartupState(next);
    void api
      .patchConfig({ startupState: next })
      .then(() => onNotify('Startup State', `Steward will start ${next} after reboot.`));
  };

  const toggleKeepAwake = () => {
    const next = !keepAwakeEnabled;
    setKeepAwakeEnabled(next);
    void api
      .patchConfig({ keepAwake: { enabled: next } })
      .then(() =>
        onNotify(
          'Keep Mac Awake',
          next
            ? keepAwakeWhen === 'tunnel'
              ? 'Mac will stay awake while Remote Tunnel is active.'
              : keepAwakeWhen === 'always'
                ? 'Mac will stay awake while Steward is open.'
                : 'Mac will stay awake while Steward has control.'
            : 'Keep-awake disabled. Normal macOS sleep restored.',
        ),
      );
  };

  const keepAwakeWhenPhrase =
    keepAwakeWhen === 'tunnel'
      ? 'while tunnel is active'
      : keepAwakeWhen === 'always'
        ? 'while Steward is open'
        : 'while Steward has control';

  const keepAwakeBadgeLabel = !keepAwake
    ? 'Standby'
    : keepAwake.mode === 'full'
      ? 'Awake · Lid closed OK'
      : keepAwake.mode === 'idle_only'
        ? 'Awake · Lid open only'
        : keepAwake.mode === 'safety_released'
          ? 'Released (Safety)'
          : keepAwake.enabled
            ? (keepAwake.when ?? 'tunnel') === 'tunnel' && !keepAwake.tunnelActive
              ? 'Standby · Tunnel off'
              : 'Standby · Normal sleep'
            : 'Off';

  const keepAwakeSubtitle = !keepAwakeEnabled
    ? 'Disabled — normal macOS sleep behavior'
    : keepAwake?.mode === 'safety_released' && keepAwake.safetyMessage
      ? keepAwake.safetyMessage
      : keepAwake?.mode === 'full'
        ? `Active ${keepAwakeWhenPhrase} · lid-closed OK`
        : keepAwake?.mode === 'idle_only'
          ? keepAwake.clamshellHelperInstalled
            ? `Active ${keepAwakeWhenPhrase} · lid-open only`
            : `Active (lid open) · enable lid-closed guard in Mac app`
          : keepAwake?.clamshellHelperInstalled
            ? `Ready · keeps Mac awake ${keepAwakeWhenPhrase}`
            : `Ready (lid open) · keeps Mac awake ${keepAwakeWhenPhrase}`;

  const visibleLatency = getDisplayableTunnelLatency(tunnelLatency, connected);
  const latencyBottleneckLabel = visibleLatency ? getLatencyBottleneckLabel(visibleLatency) : null;
  const isLatencyBad = Boolean(visibleLatency && visibleLatency.status !== 'good');
  const latencyToneClass = visibleLatency ? getLatencyToneClass(visibleLatency.status) : '';

  const memUsedPct = health ? Math.min(100, Math.max(0, Math.round(100 - health.memoryFreePercent))) : 0;
  const memBarColor =
    health?.memoryPressure === 'red'
      ? 'bg-rose-500'
      : health?.memoryPressure === 'yellow'
        ? 'bg-amber-500'
        : 'bg-emerald-500';
  const maxProcessRss = Math.max(1, ...(health?.topProcesses ?? []).map((p) => p.rssMb));
  const pendingReviewCount = skills.filter((s) => s.status === 'pending_review').length;
  const activeSkillCount = skills.filter((s) => s.status === 'active').length;

  const appearanceLabel =
    preference === 'system'
      ? `System (${resolved === 'light' ? 'Light' : 'Dark'})`
      : preference === 'light'
        ? 'Light'
        : 'Dark';

  const healthLevelLabel =
    health?.guardianLevel === 'protect'
      ? 'Critical'
      : health?.guardianLevel === 'act'
        ? 'High Load'
        : health?.guardianLevel === 'warn' || health?.guardianLevel === 'watch'
          ? 'Elevated'
          : 'Normal';

  const filteredAudit =
    auditFilter === 'all' ? auditEntries : auditEntries.filter((e) => e.actor === auditFilter);

  const renderDrilldownHeader = (title: string, right?: React.ReactNode) => (
    <header className="safe-top shrink-0 px-3 pb-2.5 bg-[#f5f6f8]/92 dark:bg-[#090b0f]/92 backdrop-blur-xl border-b border-slate-200/70 dark:border-white/[0.06] flex items-center justify-between gap-2">
      <div className="flex items-center gap-1.5 min-w-0">
        <button
          type="button"
          onClick={() => onChangeDrilldown(null)}
          aria-label="Back to Host"
          className="w-11 h-11 -ml-1 rounded-xl active:bg-slate-200/70 dark:active:bg-white/[0.06] text-slate-700 dark:text-slate-300 flex items-center justify-center shrink-0"
        >
          <ArrowLeft className="w-5 h-5" />
        </button>
        <h2 className="text-[17px] font-semibold text-slate-950 dark:text-[#f4f6fa] truncate">{title}</h2>
      </div>
      {right}
    </header>
  );

  // Drill-down: Voice-to-Text (Speech Models)
  if (drilldown === 'voice') {
    const toggleVoiceEnabled = async () => {
      if (!stt) return;
      const next = !stt.enabled;
      setSttBusy(true);
      try {
        await api.patchConfig({ stt: { enabled: next } });
        const fresh = await api.getStt();
        onSttChanged?.(fresh);
        onNotify('Voice-to-Text', next ? 'Voice input enabled in chat.' : 'Voice input hidden in chat.');
      } catch (err) {
        onNotify('Update Failed', err instanceof Error ? err.message : 'Could not update setting');
      } finally {
        setSttBusy(false);
      }
    };

    const toggleRemoveFillers = async () => {
      if (!stt) return;
      const next = stt.removeFillerWords === false;
      setSttBusy(true);
      try {
        await api.patchConfig({ stt: { removeFillerWords: next } });
        const fresh = await api.getStt();
        onSttChanged?.(fresh);
        onNotify(
          'Filler Word Cleanup',
          next ? 'Stripping spoken pauses (um, uh, ah, er, hmm).' : 'Keeping raw spoken filler words.',
        );
      } catch (err) {
        onNotify('Update Failed', err instanceof Error ? err.message : 'Could not update setting');
      } finally {
        setSttBusy(false);
      }
    };

    const handleScanStt = async () => {
      setSttBusy(true);
      try {
        const fresh = await api.scanStt();
        onSttChanged?.(fresh);
        onNotify(
          'Model Scan Complete',
          fresh.active && fresh.activeModelName
            ? `Active: ${fresh.activeModelName}${fresh.activeModelSourceLabel ? ` (${fresh.activeModelSourceLabel})` : ''}`
            : 'No local speech models detected yet. Download one below.',
        );
      } catch (err) {
        onNotify('Scan Failed', err instanceof Error ? err.message : 'Could not scan models');
      } finally {
        setSttBusy(false);
      }
    };

    const handleDownloadStt = async (model: SttModelEntry) => {
      setSttBusy(true);
      try {
        const fresh = await api.downloadSttModel(model.id);
        onSttChanged?.(fresh);
        onNotify('Downloading Model', `Downloading ${model.name} on your Mac…`);
      } catch (err) {
        onNotify('Download Failed', err instanceof Error ? err.message : 'Could not start download');
      } finally {
        setSttBusy(false);
      }
    };

    const handleCancelStt = async () => {
      setSttBusy(true);
      try {
        const fresh = await api.cancelSttDownload();
        onSttChanged?.(fresh);
        onNotify('Download Cancelled', 'Stopped model download.');
      } catch (err) {
        onNotify('Cancel Failed', err instanceof Error ? err.message : 'Could not cancel download');
      } finally {
        setSttBusy(false);
      }
    };

    const handleActivateStt = async (model: SttModelEntry) => {
      setSttBusy(true);
      try {
        const fresh = await api.activateSttModel(model.id);
        onSttChanged?.(fresh);
        onNotify('Voice-to-Text Active', `Using ${model.name} for voice input.`);
      } catch (err) {
        onNotify('Activation Failed', err instanceof Error ? err.message : 'Could not activate model');
      } finally {
        setSttBusy(false);
      }
    };

    const handleDeleteSttConfirmed = async () => {
      if (!sttModelToDelete) return;
      const target = sttModelToDelete;
      setSttBusy(true);
      try {
        const fresh = await api.deleteSttModel(target.id);
        onSttChanged?.(fresh);
        router.closeSheet();
        onNotify('Model Removed', `Deleted ${target.name} from Steward storage.`);
      } catch (err) {
        onNotify('Delete Failed', err instanceof Error ? err.message : 'Could not delete model');
      } finally {
        setSttBusy(false);
      }
    };

    return (
      <div className="flex-1 min-h-0 flex flex-col bg-[#f5f6f8] dark:bg-[#090b0f]">
        {renderDrilldownHeader(
          'Voice-to-Text',
          <button
            type="button"
            onClick={() => void handleScanStt()}
            disabled={sttBusy}
            aria-label="Scan Mac for existing speech models"
            className="w-11 h-11 rounded-xl active:bg-slate-200/70 dark:active:bg-white/[0.06] text-slate-600 dark:text-slate-300 flex items-center justify-center disabled:opacity-40"
          >
            <RefreshCw className={`w-4 h-4 ${sttBusy ? 'animate-spin' : ''}`} />
          </button>,
        )}
        <div className="flex-1 min-h-0 scroll-y-touch px-4 py-4 space-y-4">
          {/* Status Summary Card */}
          <div className="rounded-[18px] bg-white border border-slate-200/70 dark:bg-[#12151c] dark:border-white/[0.07] p-4 space-y-3">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 space-y-1">
                <div className="text-[15px] font-semibold text-slate-950 dark:text-[#f4f6fa]">
                  {stt?.active ? 'Voice Input Active' : stt?.downloadingModelId ? 'Downloading Model…' : 'Voice Input Not Active'}
                </div>
                <p className="text-[13px] text-slate-500 dark:text-[#9ba3b4] leading-snug">
                  {stt?.active
                    ? `Transcribing locally on your Mac with ${stt.activeModelName}${stt.activeModelSourceLabel ? ` (${stt.activeModelSourceLabel})` : ''}.`
                    : 'The mic button stays hidden in chat until a speech-to-text model is active. Existing models from Hex, FluidAudio, or Whisper apps are reused automatically.'}
                </p>
              </div>
              <span
                className={`px-2.5 py-1 rounded-full text-[12px] font-semibold shrink-0 ${
                  stt?.active
                    ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-400'
                    : stt?.downloadingModelId
                      ? 'bg-amber-50 text-amber-700 dark:bg-amber-500/15 dark:text-amber-400'
                      : 'bg-slate-100 text-slate-600 dark:bg-white/[0.07] dark:text-[#9ba3b4]'
                }`}
              >
                {stt?.active ? 'Active' : stt?.downloadingModelId ? 'Downloading' : 'Inactive'}
              </span>
            </div>

            {stt && !stt.supported && (
              <div className="rounded-xl bg-amber-50 border border-amber-200/80 dark:bg-amber-500/10 dark:border-amber-500/25 px-3 py-2.5 text-[13px] text-amber-800 dark:text-amber-300">
                Local speech-to-text requires macOS with the bundled steward-stt engine.
              </div>
            )}

            {stt?.supported && (
              <>
                <button
                  type="button"
                  role="switch"
                  aria-checked={stt.enabled}
                  disabled={sttBusy}
                  onClick={() => void toggleVoiceEnabled()}
                  className="w-full min-h-[48px] pt-2 border-t border-slate-200/60 dark:border-white/[0.06] flex items-center justify-between gap-3 text-left"
                >
                  <div className="min-w-0">
                    <div className="text-[14.5px] font-medium text-slate-950 dark:text-[#f4f6fa]">Show Mic in Chat</div>
                    <div className="text-[12.5px] text-slate-500 dark:text-[#9ba3b4]">
                      {stt.enabled ? 'Visible whenever a model is active' : 'Hidden in all mobile chat composers'}
                    </div>
                  </div>
                  <span
                    className={`w-12 h-7 rounded-full p-0.5 flex shrink-0 transition-colors ${
                      stt.enabled ? 'bg-emerald-500 justify-end' : 'bg-slate-300 dark:bg-white/15 justify-start'
                    }`}
                  >
                    <span className="w-6 h-6 rounded-full bg-white shadow-xs" />
                  </span>
                </button>

                <button
                  type="button"
                  role="switch"
                  aria-checked={stt.removeFillerWords !== false}
                  disabled={sttBusy}
                  onClick={() => void toggleRemoveFillers()}
                  className="w-full min-h-[48px] pt-2 border-t border-slate-200/60 dark:border-white/[0.06] flex items-center justify-between gap-3 text-left"
                >
                  <div className="min-w-0">
                    <div className="text-[14.5px] font-medium text-slate-950 dark:text-[#f4f6fa]">
                      Remove Spoken Pauses
                    </div>
                    <div className="text-[12.5px] text-slate-500 dark:text-[#9ba3b4]">
                      Automatically strip “um”, “uh”, “ah”, “er”, and “hmm”
                    </div>
                  </div>
                  <span
                    className={`w-12 h-7 rounded-full p-0.5 flex shrink-0 transition-colors ${
                      stt.removeFillerWords !== false
                        ? 'bg-emerald-500 justify-end'
                        : 'bg-slate-300 dark:bg-white/15 justify-start'
                    }`}
                  >
                    <span className="w-6 h-6 rounded-full bg-white shadow-xs" />
                  </span>
                </button>
              </>
            )}

            {stt?.lastError && (
              <div className="rounded-xl bg-rose-50 border border-rose-200/80 dark:bg-rose-500/10 dark:border-rose-500/25 px-3 py-2 text-[12.5px] text-rose-700 dark:text-rose-300">
                {stt.lastError}
              </div>
            )}
          </div>

          {/* Speech Models List */}
          {stt?.supported && (
            <div className="space-y-2.5">
              <div className="flex items-center justify-between px-1">
                <span className="text-[13px] font-semibold text-slate-500 dark:text-[#9ba3b4]">Speech Models</span>
                <button
                  type="button"
                  onClick={() => void handleScanStt()}
                  disabled={sttBusy}
                  className="min-h-[36px] px-2.5 rounded-lg text-[13px] font-semibold text-emerald-700 active:bg-emerald-50 dark:text-emerald-400 dark:active:bg-emerald-500/10"
                >
                  Scan Mac
                </button>
              </div>

              <div className="space-y-2.5">
                {stt.models.map((model) => {
                  const isDownloading = model.state === 'downloading';
                  const pct = Math.round((model.downloadProgress ?? 0) * 100);
                  return (
                    <div
                      key={model.id}
                      className={`rounded-[18px] bg-white border dark:bg-[#12151c] p-4 space-y-3 ${
                        model.active
                          ? 'border-emerald-500/50 dark:border-emerald-500/40'
                          : 'border-slate-200/70 dark:border-white/[0.07]'
                      }`}
                    >
                      <div className="space-y-1">
                        <div className="flex items-center flex-wrap gap-1.5">
                          <span className="text-[15px] font-semibold text-slate-950 dark:text-[#f4f6fa]">
                            {model.name}
                          </span>
                          {model.recommended && (
                            <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-400">
                              Recommended
                            </span>
                          )}
                          {model.installed && model.sourceLabel && (
                            <span className="px-2 py-0.5 rounded-full text-[11px] font-medium bg-slate-100 text-slate-600 dark:bg-white/[0.08] dark:text-[#c7cfdf]">
                              {model.sourceLabel}
                            </span>
                          )}
                        </div>
                        <div className="text-[12.5px] text-slate-500 dark:text-[#9ba3b4] leading-snug">
                          {model.sizeLabel} · {model.languages} — {model.description}
                        </div>
                      </div>

                      {isDownloading && (
                        <div className="space-y-1.5">
                          <div className="h-2 rounded-full bg-slate-100 dark:bg-[#1e2330] overflow-hidden">
                            <div
                              className="h-full rounded-full bg-emerald-500 transition-all duration-200"
                              style={{ width: `${Math.max(4, pct)}%` }}
                            />
                          </div>
                          <div className="text-[12px] text-slate-500 dark:text-[#9ba3b4] tabular-nums">
                            {model.downloadMessage || `Downloading… ${pct}%`}
                          </div>
                        </div>
                      )}

                      {model.error && !isDownloading && (
                        <div className="text-[12.5px] text-rose-600 dark:text-rose-400">{model.error}</div>
                      )}

                      <div className="flex items-center gap-2">
                        {isDownloading ? (
                          <button
                            type="button"
                            onClick={() => void handleCancelStt()}
                            disabled={sttBusy}
                            className="flex-1 min-h-[44px] rounded-xl bg-slate-100 active:bg-slate-200 text-slate-800 dark:bg-white/[0.08] dark:active:bg-white/[0.14] dark:text-white text-[14px] font-semibold flex items-center justify-center gap-1.5 transition active:scale-[0.98]"
                          >
                            <X className="w-4 h-4" />
                            <span>Cancel Download</span>
                          </button>
                        ) : model.active ? (
                          <div className="flex-1 min-h-[44px] rounded-xl bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-400 text-[14px] font-semibold flex items-center justify-center gap-1.5">
                            <Check className="w-4 h-4" />
                            <span>Active Model</span>
                          </div>
                        ) : model.installed ? (
                          <button
                            type="button"
                            onClick={() => void handleActivateStt(model)}
                            disabled={sttBusy}
                            className="flex-1 min-h-[44px] rounded-xl bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:active:bg-emerald-400 dark:text-slate-950 text-[14px] font-semibold flex items-center justify-center gap-1.5 transition active:scale-[0.98] disabled:opacity-40"
                          >
                            <Check className="w-4 h-4" />
                            <span>Use This Model</span>
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => void handleDownloadStt(model)}
                            disabled={sttBusy || Boolean(stt.downloadingModelId)}
                            className="flex-1 min-h-[44px] rounded-xl bg-slate-900 active:bg-slate-800 text-white dark:bg-white dark:active:bg-slate-200 dark:text-slate-950 text-[14px] font-semibold flex items-center justify-center gap-1.5 transition active:scale-[0.98] disabled:opacity-40"
                          >
                            {sttBusy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />}
                            <span>Download ({model.sizeLabel})</span>
                          </button>
                        )}

                        {model.installed && model.canDelete && !isDownloading && (
                          <button
                            type="button"
                            onClick={() => router.openSheet({ kind: 'delete-stt-model', modelId: model.id })}
                            disabled={sttBusy}
                            aria-label={`Delete ${model.name}`}
                            className="w-11 h-11 rounded-xl bg-rose-50 active:bg-rose-100 text-rose-600 dark:bg-rose-500/12 dark:active:bg-rose-500/20 dark:text-rose-400 flex items-center justify-center shrink-0 transition active:scale-95"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        <ConfirmSheet
          open={Boolean(sttModelToDelete)}
          onClose={() => router.closeSheet()}
          onConfirm={() => void handleDeleteSttConfirmed()}
          title={`Delete ${sttModelToDelete?.name ?? 'model'}?`}
          description="This removes the model downloaded by Steward from your Mac to free disk space. Models belonging to Hex or other apps are never touched."
          confirmLabel="Delete Model"
          destructive
          busy={sttBusy}
        />
      </div>
    );
  }

  // Drill-down: Top Processes & Memory Details
  if (drilldown === 'processes') {
    return (
      <div className="flex-1 min-h-0 flex flex-col bg-[#f5f6f8] dark:bg-[#090b0f]">
        {renderDrilldownHeader('Memory & Processes')}
        <div className="flex-1 min-h-0 scroll-y-touch px-4 py-4 space-y-4">
          <div className="rounded-[18px] bg-white border border-slate-200/70 dark:bg-[#12151c] dark:border-white/[0.07] p-4 space-y-3">
            <div className="flex items-baseline justify-between">
              <div className="text-[15px] font-semibold text-slate-950 dark:text-[#f4f6fa]">Memory Pressure</div>
              <span className="text-[13px] font-semibold text-emerald-700 dark:text-emerald-400">
                {healthLevelLabel}
              </span>
            </div>
            <div className="h-2 rounded-full bg-slate-100 dark:bg-[#1e2330] overflow-hidden">
              <div className={`h-full rounded-full ${memBarColor}`} style={{ width: `${memUsedPct}%` }} />
            </div>
            <div className="flex justify-between text-[12.5px] text-slate-500 dark:text-[#9ba3b4] tabular-nums">
              <span>{memUsedPct}% used</span>
              <span>Swap: {health ? `${health.swapUsedMb} MB` : '—'}</span>
            </div>
          </div>

          <div className="rounded-[18px] bg-white border border-slate-200/70 dark:bg-[#12151c] dark:border-white/[0.07] p-4 space-y-3">
            <div className="text-[14px] font-semibold text-slate-950 dark:text-[#f4f6fa]">Top Memory Processes</div>
            {(health?.topProcesses ?? []).length === 0 ? (
              <div className="text-[13px] text-slate-500 dark:text-[#9ba3b4] py-2">Waiting for telemetry…</div>
            ) : (
              <div className="space-y-3">
                {health!.topProcesses.slice(0, 10).map((p) => {
                  const pct = Math.max(6, Math.round((p.rssMb / maxProcessRss) * 100));
                  return (
                    <div key={p.pid} className="space-y-1">
                      <div className="flex items-center justify-between gap-2 text-[13.5px]">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="text-slate-900 dark:text-[#f4f6fa] font-medium truncate">{p.name}</span>
                          {p.protected && (
                            <Shield className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" aria-label="Protected" />
                          )}
                        </div>
                        <span className="text-slate-600 dark:text-[#9ba3b4] tabular-nums shrink-0">
                          {Math.round(p.rssMb)} MB
                        </span>
                      </div>
                      <div className="h-1.5 w-full rounded-full bg-slate-100 dark:bg-[#1e2330] overflow-hidden">
                        <div
                          className={`h-full rounded-full ${p.protected ? 'bg-emerald-500' : 'bg-slate-400 dark:bg-slate-500'}`}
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
      </div>
    );
  }

  // Drill-down: Activity Log
  if (drilldown === 'audit') {
    return (
      <div className="flex-1 min-h-0 flex flex-col bg-[#f5f6f8] dark:bg-[#090b0f]">
        {renderDrilldownHeader(
          'Activity Log',
          <button
            type="button"
            onClick={onRefreshAudit}
            aria-label="Refresh activity log"
            className="w-11 h-11 rounded-xl active:bg-slate-200/70 dark:active:bg-white/[0.06] text-slate-600 dark:text-slate-300 flex items-center justify-center"
          >
            <RefreshCw className="w-4 h-4" />
          </button>,
        )}
        <div className="flex-1 min-h-0 scroll-y-touch px-4 py-4 space-y-4">
          <div className="grid grid-cols-3 gap-1 p-1 rounded-[14px] bg-[#e8ecf1] dark:bg-[#151922]">
            {(
              [
                { id: 'all', label: 'All' },
                { id: 'agent', label: 'Steward' },
                { id: 'phone', label: 'You' },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() =>
                  router.updatePageMinor((page) =>
                    page.kind === 'host' ? { ...page, auditFilter: opt.id } : page,
                  )
                }
                className={`min-h-[38px] rounded-[10px] text-[13px] font-semibold transition ${
                  auditFilter === opt.id
                    ? 'bg-white text-slate-950 shadow-xs dark:bg-[#232938] dark:text-[#f4f6fa] dark:shadow-none'
                    : 'text-slate-600 dark:text-[#9ba3b4]'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          {filteredAudit.length === 0 ? (
            <div className="rounded-[18px] bg-white border border-slate-200/70 dark:bg-[#12151c] dark:border-white/[0.07] p-6 text-center text-[14px] text-slate-500 dark:text-[#9ba3b4]">
              No activity recorded yet.
            </div>
          ) : (
            <div className="rounded-[18px] bg-white border border-slate-200/70 dark:bg-[#12151c] dark:border-white/[0.07] divide-y divide-slate-200/60 dark:divide-white/[0.06] overflow-hidden">
              {filteredAudit.map((e) => (
                <div key={e.id} className="p-4 space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="text-[14.5px] font-semibold text-slate-950 dark:text-[#f4f6fa] capitalize truncate">
                      {e.action.replace(/_/g, ' ')}
                    </div>
                    <span
                      className={`text-[12px] font-semibold capitalize shrink-0 ${
                        e.outcome === 'ok'
                          ? 'text-emerald-700 dark:text-emerald-400'
                          : e.outcome === 'blocked' || e.outcome === 'denied'
                            ? 'text-amber-700 dark:text-amber-400'
                            : 'text-rose-600 dark:text-rose-400'
                      }`}
                    >
                      {e.outcome}
                    </span>
                  </div>
                  <p className="text-[13.5px] text-slate-600 dark:text-[#9ba3b4] leading-snug break-words">
                    {e.summary}
                  </p>
                  {e.screenshots && (e.screenshots.beforeUrl || e.screenshots.afterUrl) && (
                    <div
                      className={`grid gap-2 pt-1.5 ${
                        e.screenshots.beforeUrl && e.screenshots.afterUrl ? 'grid-cols-2' : 'grid-cols-1'
                      }`}
                    >
                      {e.screenshots.beforeUrl && (
                        <button
                          type="button"
                          onClick={() => onPreviewImage(e.screenshots!.beforeUrl!, `${e.action} · Before`)}
                          className="text-left"
                        >
                          <img
                            src={e.screenshots.beforeUrl}
                            alt="Before"
                            loading="lazy"
                            className="rounded-xl border border-slate-200/80 dark:border-white/[0.08] w-full"
                          />
                        </button>
                      )}
                      {e.screenshots.afterUrl && (
                        <button
                          type="button"
                          onClick={() => onPreviewImage(e.screenshots!.afterUrl!, `${e.action} · After`)}
                          className="text-left"
                        >
                          <img
                            src={e.screenshots.afterUrl}
                            alt="After"
                            loading="lazy"
                            className="rounded-xl border border-slate-200/80 dark:border-white/[0.08] w-full"
                          />
                        </button>
                      )}
                    </div>
                  )}
                  <div className="text-[12px] text-slate-400 dark:text-[#687182] capitalize tabular-nums">
                    {e.actor} · {relativeTimeAgo(e.timestamp)}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    );
  }

  // Drill-down: Skills & Memory
  if (drilldown === 'skills') {
    return (
      <div className="flex-1 min-h-0 flex flex-col bg-[#f5f6f8] dark:bg-[#090b0f]">
        {renderDrilldownHeader(
          'Skills & Memory',
          <button
            type="button"
            onClick={() => void handleRunReview()}
            disabled={busy}
            className="h-10 px-3.5 rounded-full bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:text-slate-950 text-[13px] font-semibold disabled:opacity-50"
          >
            {busy ? 'Reviewing…' : 'Run Review'}
          </button>,
        )}
        <div className="flex-1 min-h-0 scroll-y-touch px-4 py-4 space-y-5">
          {skills.length === 0 ? (
            <div className="rounded-[18px] bg-white border border-slate-200/70 dark:bg-[#12151c] dark:border-white/[0.07] p-5 text-[14px] text-slate-600 dark:text-[#9ba3b4] leading-relaxed">
              Steward reviews your recent activity periodically and turns repeated workflows into reusable skills here.
            </div>
          ) : (
            <div className="rounded-[18px] bg-white border border-slate-200/70 dark:bg-[#12151c] dark:border-white/[0.07] divide-y divide-slate-200/60 dark:divide-white/[0.06] overflow-hidden">
              {skills.map((s) => (
                <div key={s.name} className="p-4 space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[15px] font-semibold text-slate-950 dark:text-[#f4f6fa] truncate">
                      {s.name}
                    </span>
                    <span
                      className={`text-[12px] font-semibold capitalize shrink-0 ${
                        s.status === 'active'
                          ? 'text-emerald-700 dark:text-emerald-400'
                          : s.status === 'pending_review'
                            ? 'text-amber-700 dark:text-amber-400'
                            : 'text-slate-400 dark:text-[#687182]'
                      }`}
                    >
                      {s.status.replace(/_/g, ' ')}
                    </span>
                  </div>
                  <p className="text-[13.5px] text-slate-600 dark:text-[#9ba3b4] leading-relaxed">{s.description}</p>
                  {s.status === 'pending_review' && (
                    <div className="grid grid-cols-2 gap-2 pt-1">
                      <button
                        type="button"
                        onClick={() => void api.setSkillStatus(s.name, 'disabled').then(loadEvolution)}
                        className="h-11 rounded-xl bg-[#f5f6f8] active:bg-slate-200 text-slate-800 dark:bg-[#181c26] dark:text-slate-200 font-semibold text-[14px]"
                      >
                        Disable
                      </button>
                      <button
                        type="button"
                        onClick={() => void api.setSkillStatus(s.name, 'active').then(loadEvolution)}
                        className="h-11 rounded-xl bg-emerald-600 active:bg-emerald-700 text-white dark:bg-emerald-500 dark:text-slate-950 font-semibold text-[14px]"
                      >
                        Approve Skill
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}

          <div className="rounded-[18px] bg-white border border-slate-200/70 dark:bg-[#12151c] dark:border-white/[0.07] divide-y divide-slate-200/60 dark:divide-white/[0.06] overflow-hidden">
            {[
              { key: 'working' as const, label: 'Working Memory (24h)', body: memory.working || '(Empty)' },
              { key: 'projects' as const, label: 'Known Projects', body: memory.projects || '(Empty)' },
              ...(reviews.length > 0
                ? [{ key: 'review' as const, label: 'Latest Review Report', body: reviews[0].content }]
                : []),
            ].map((sec) => {
              const open = expandedMemory === sec.key;
              return (
                <div key={sec.key}>
                  <button
                    type="button"
                    onClick={() =>
                      router.updatePageMinor((page) =>
                        page.kind === 'host'
                          ? { ...page, expandedMemory: open ? null : sec.key }
                          : page,
                      )
                    }
                    className="w-full min-h-[52px] px-4 py-3 flex items-center justify-between text-left active:bg-slate-100/80 dark:active:bg-[#1a1f2b]"
                  >
                    <span className="text-[14.5px] font-medium text-slate-950 dark:text-[#f4f6fa]">{sec.label}</span>
                    {open ? (
                      <ChevronDown className="w-4 h-4 text-slate-400" />
                    ) : (
                      <ChevronRight className="w-4 h-4 text-slate-400" />
                    )}
                  </button>
                  {open && (
                    <pre className="px-4 pb-4 text-[12px] text-slate-600 dark:text-[#9ba3b4] whitespace-pre-wrap max-h-56 overflow-y-auto leading-relaxed">
                      {sec.body}
                    </pre>
                  )}
                </div>
              );
            })}
          </div>

          <button
            type="button"
            onClick={() => router.openSheet({ kind: 'rollback-review' })}
            disabled={busy}
            className="w-full h-12 rounded-2xl bg-white border border-slate-200/70 active:bg-slate-100 text-slate-700 dark:bg-[#12151c] dark:border-white/[0.07] dark:text-slate-300 font-semibold text-[14.5px] flex items-center justify-center gap-2"
          >
            <RotateCcw className="w-4 h-4" />
            <span>Roll Back Last Review…</span>
          </button>
        </div>

        <ConfirmSheet
          open={showRollbackConfirm}
          onClose={() => router.closeSheet()}
          onConfirm={() => void handleRollbackConfirmed()}
          title="Roll Back Last Review?"
          description="This reverts Steward's ~/.steward skills and memory folder to the previous git commit."
          confirmLabel="Roll Back"
          destructive
          busy={busy}
        />
      </div>
    );
  }

  // Drill-down: Security & Alerts
  if (drilldown === 'security') {
    const activePasskeys = (passkeyInfo?.passkeys ?? []).filter((p) => p.matchesCurrentOrigin);
    const currentRpId =
      passkeyInfo?.currentRpId || (typeof window !== 'undefined' ? window.location.hostname : '');
    const passkeySupported = passkeyInfo?.passkeySupportedOrigin ?? true;

    return (
      <div className="flex-1 min-h-0 flex flex-col bg-[#f5f6f8] dark:bg-[#090b0f]">
        {renderDrilldownHeader('Security & Alerts')}
        <div className="flex-1 min-h-0 scroll-y-touch px-4 py-4 space-y-4">
          <div className="rounded-[18px] bg-white border border-slate-200/70 dark:bg-[#12151c] dark:border-white/[0.07] divide-y divide-slate-200/60 dark:divide-white/[0.06] overflow-hidden">
            <button
              type="button"
              onClick={() => void handleRegisterPasskey()}
              disabled={busy || !passkeySupported}
              className="w-full min-h-[64px] px-4 py-3.5 flex items-center justify-between gap-3 text-left active:bg-slate-100/80 dark:active:bg-[#1a1f2b] disabled:opacity-50"
            >
              <div className="flex items-center gap-3 min-w-0">
                <div className="w-10 h-10 rounded-xl bg-[#f5f6f8] dark:bg-[#181c26] text-emerald-600 dark:text-emerald-400 flex items-center justify-center shrink-0">
                  <Fingerprint className="w-5 h-5" />
                </div>
                <div className="min-w-0">
                  <div className="text-[15px] font-semibold text-slate-950 dark:text-[#f4f6fa]">
                    {activePasskeys.length > 0 ? 'Add Another Passkey' : 'Set Up Face ID / Passkey'}
                  </div>
                  <div className="text-[12.5px] text-slate-500 dark:text-[#9ba3b4] break-words">
                    {!passkeySupported
                      ? 'Requires HTTPS on a domain name (not an IP address)'
                      : activePasskeys.length > 0
                        ? `${activePasskeys.length} active for ${currentRpId}`
                        : currentRpId
                          ? `One-tap unlock for ${currentRpId}`
                          : 'One-tap biometric unlock on this phone'}
                  </div>
                </div>
              </div>
              <ChevronRight className="w-4 h-4 text-slate-300 dark:text-[#4b5365] shrink-0" />
            </button>

            <button
              type="button"
              onClick={() => void handleEnablePush()}
              className="w-full min-h-[64px] px-4 py-3.5 flex items-center justify-between gap-3 text-left active:bg-slate-100/80 dark:active:bg-[#1a1f2b]"
            >
              <div className="flex items-center gap-3 min-w-0">
                <div className="w-10 h-10 rounded-xl bg-[#f5f6f8] dark:bg-[#181c26] text-slate-700 dark:text-slate-300 flex items-center justify-center shrink-0">
                  <Bell className="w-5 h-5" />
                </div>
                <div className="min-w-0">
                  <div className="text-[15px] font-semibold text-slate-950 dark:text-[#f4f6fa]">Push Notifications</div>
                  <div className="text-[12.5px] text-slate-500 dark:text-[#9ba3b4]">
                    Decisions, completions, errors, and memory alerts
                  </div>
                </div>
              </div>
              <ChevronRight className="w-4 h-4 text-slate-300 dark:text-[#4b5365] shrink-0" />
            </button>
          </div>

          {passkeyInfo?.isEphemeralOrigin && (
            <div className="rounded-[18px] bg-white border border-slate-200/70 dark:bg-[#12151c] dark:border-white/[0.07] px-4 py-3.5 flex items-start gap-2.5 text-[13px] text-slate-600 dark:text-[#9ba3b4] leading-snug">
              <Info className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
              <span>
                You&apos;re connected via a temporary Quick Tunnel (<span className="font-mono text-[12px]">{currentRpId}</span>). Passkeys are bound to the domain and will stop working when the URL rotates — switch to a Cloudflare Named Tunnel for permanent Face ID.
              </span>
            </div>
          )}

          {passkeyInfo && passkeyInfo.passkeys.length > 0 && (
            <div className="space-y-2">
              <div className="px-1 text-[12.5px] font-semibold text-slate-500 dark:text-[#9ba3b4] uppercase tracking-wider">
                Saved Passkeys
              </div>
              <div className="rounded-[18px] bg-white border border-slate-200/70 dark:bg-[#12151c] dark:border-white/[0.07] divide-y divide-slate-200/60 dark:divide-white/[0.06] overflow-hidden">
                {passkeyInfo.passkeys.map((pk) => (
                  <div key={pk.id} className="px-4 py-3 flex items-center justify-between gap-2">
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex items-center gap-2">
                        <span className="text-[14.5px] font-semibold text-slate-950 dark:text-[#f4f6fa] truncate">
                          {pk.label}
                        </span>
                        <span
                          className={`text-[11.5px] font-semibold px-2 py-0.5 rounded-full shrink-0 ${
                            pk.matchesCurrentOrigin
                              ? 'bg-emerald-500/12 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-400'
                              : 'bg-slate-100 text-slate-500 dark:bg-white/[0.06] dark:text-[#9ba3b4]'
                          }`}
                        >
                          {pk.matchesCurrentOrigin ? 'This address' : 'Other address'}
                        </span>
                      </div>
                      <div className="text-[12.5px] text-slate-500 dark:text-[#9ba3b4] truncate">
                        {pk.rpId ?? 'Previous address (legacy)'} · Added {relativeTimeAgo(pk.createdAt)}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => router.openSheet({ kind: 'delete-passkey', passkeyId: pk.id })}
                      aria-label={`Remove ${pk.label} passkey`}
                      className="w-11 h-11 rounded-xl active:bg-rose-500/10 text-slate-400 active:text-rose-600 dark:text-[#687182] dark:active:text-rose-400 flex items-center justify-center shrink-0"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        <ConfirmSheet
          open={Boolean(passkeyToDelete)}
          onClose={() => router.closeSheet()}
          onConfirm={() => void handleDeletePasskeyConfirmed()}
          title="Remove Passkey?"
          description={
            passkeyToDelete?.rpId
              ? `Remove this ${passkeyToDelete.label} passkey for ${passkeyToDelete.rpId} from Steward? You can always unlock with your passcode and add a new one.`
              : 'Remove this legacy passkey from Steward? You can unlock with your passcode and set up a new passkey for your current address.'
          }
          confirmLabel="Remove Passkey"
          destructive
          busy={busy}
        />
      </div>
    );
  }

  // Drill-down: Host & Model Configuration
  if (drilldown === 'config') {
    return (
      <div className="flex-1 min-h-0 flex flex-col bg-[#f5f6f8] dark:bg-[#090b0f]">
        {renderDrilldownHeader('Model & Host Settings')}
        <div className="flex-1 min-h-0 scroll-y-touch px-4 py-4">
          <form
            onSubmit={handleSaveConfig}
            className="rounded-[18px] bg-white border border-slate-200/70 dark:bg-[#12151c] dark:border-white/[0.07] p-4 space-y-4"
          >
            <div>
              <label className="block text-[13px] font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                Default Claude Model
              </label>
              <select
                value={claudeModel}
                onChange={(e) => setClaudeModel(e.target.value)}
                className="w-full h-12 rounded-xl bg-[#f5f6f8] border border-slate-200/90 px-3.5 text-[16px] text-slate-950 focus:outline-none focus:border-emerald-600 dark:bg-[#090b0f] dark:border-white/[0.1] dark:text-white"
              >
                <option value="opus">Claude Opus (Default)</option>
                <option value="sonnet">Claude Sonnet</option>
                <option value="haiku">Claude Haiku</option>
              </select>
            </div>

            <div>
              <label className="block text-[13px] font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                Screen Sharing Password <span className="text-slate-400 font-normal">(Optional)</span>
              </label>
              <div className="relative">
                <input
                  type={showVncPass ? 'text' : 'password'}
                  value={vncPassword}
                  onChange={(e) => setVncPassword(e.target.value)}
                  placeholder="Blank if passwordless local sharing"
                  className="w-full h-12 rounded-xl bg-[#f5f6f8] border border-slate-200/90 pl-3.5 pr-12 text-[16px] text-slate-950 placeholder:text-slate-400 focus:outline-none focus:border-emerald-600 dark:bg-[#090b0f] dark:border-white/[0.1] dark:text-white"
                />
                <button
                  type="button"
                  onClick={() => setShowVncPass((v) => !v)}
                  aria-label={showVncPass ? 'Hide password' : 'Show password'}
                  className="absolute right-0.5 top-1/2 -translate-y-1/2 w-11 h-11 flex items-center justify-center text-slate-500"
                >
                  {showVncPass ? <EyeOff className="w-5 h-5" /> : <Eye className="w-5 h-5" />}
                </button>
              </div>
            </div>

            <div>
              <div className="text-[13px] font-medium text-slate-700 dark:text-slate-300 mb-2">
                Memory Guardian Free Memory % Thresholds
              </div>
              <div className="grid grid-cols-2 gap-2.5">
                {[
                  { label: 'Watch %', val: watchPct, set: setWatchPct },
                  { label: 'Warn %', val: warnPct, set: setWarnPct },
                  { label: 'Act %', val: actPct, set: setActPct },
                  { label: 'Protect %', val: protectPct, set: setProtectPct },
                ].map((item) => (
                  <div key={item.label} className="rounded-xl bg-[#f5f6f8] dark:bg-[#181c26] p-2.5">
                    <label className="block text-[12px] text-slate-500 dark:text-[#9ba3b4] mb-1">{item.label}</label>
                    <input
                      type="number"
                      inputMode="numeric"
                      min={1}
                      max={80}
                      value={item.val}
                      onChange={(e) => item.set(Number(e.target.value))}
                      className="w-full h-10 rounded-lg bg-white border border-slate-200/90 px-3 text-[16px] text-slate-950 dark:bg-[#090b0f] dark:border-white/[0.1] dark:text-white tabular-nums"
                    />
                  </div>
                ))}
              </div>
            </div>

            <div className="space-y-3 pt-1 border-t border-slate-200/70 dark:border-white/[0.06]">
              <div className="text-[13px] font-medium text-slate-700 dark:text-slate-300">Keep Mac Awake</div>

              <div className="space-y-1.5">
                <div className="text-[12px] text-slate-500 dark:text-[#9ba3b4]">Keep awake when</div>
                <div className="grid grid-cols-3 gap-1 p-1 rounded-[14px] bg-[#e8ecf1] dark:bg-[#151922]">
                  {(
                    [
                      { id: 'tunnel', label: 'Tunnel On' },
                      { id: 'always', label: 'App Open' },
                      { id: 'control', label: 'In Control' },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setKeepAwakeWhen(opt.id)}
                      className={`min-h-[44px] rounded-[10px] text-[13px] font-semibold transition ${
                        keepAwakeWhen === opt.id
                          ? 'bg-white text-slate-950 shadow-xs dark:bg-[#232938] dark:text-[#f4f6fa] dark:shadow-none'
                          : 'text-slate-600 dark:text-[#9ba3b4]'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              <button
                type="button"
                role="switch"
                aria-checked={keepAwakeAllowLidClosed}
                onClick={() => setKeepAwakeAllowLidClosed((v) => !v)}
                className="w-full min-h-[52px] rounded-xl bg-[#f5f6f8] dark:bg-[#181c26] px-3 py-2.5 flex items-center justify-between gap-3 text-left"
              >
                <div className="min-w-0">
                  <div className="text-[14px] font-medium text-slate-950 dark:text-[#f4f6fa]">
                    Stay awake with lid closed
                  </div>
                  <div className="text-[12px] text-slate-500 dark:text-[#9ba3b4]">
                    {keepAwake?.clamshellHelperInstalled
                      ? 'Crash-safe sleep guard installed on Mac'
                      : 'Enable one-time lid-closed guard in Steward Mac app'}
                  </div>
                </div>
                <span
                  className={`w-12 h-7 rounded-full p-0.5 flex shrink-0 transition-colors ${
                    keepAwakeAllowLidClosed ? 'bg-emerald-500 justify-end' : 'bg-slate-300 dark:bg-white/15 justify-start'
                  }`}
                >
                  <span className="w-6 h-6 rounded-full bg-white shadow-xs" />
                </span>
              </button>

              <button
                type="button"
                role="switch"
                aria-checked={keepAwakeThermalLidClosed}
                onClick={() => setKeepAwakeThermalLidClosed((v) => !v)}
                className="w-full min-h-[52px] rounded-xl bg-[#f5f6f8] dark:bg-[#181c26] px-3 py-2.5 flex items-center justify-between gap-3 text-left"
              >
                <div className="min-w-0">
                  <div className="text-[14px] font-medium text-slate-950 dark:text-[#f4f6fa]">
                    Thermal protection (lid closed)
                  </div>
                  <div className="text-[12px] text-slate-500 dark:text-[#9ba3b4]">
                    Release lock &amp; notify if Mac overheats
                  </div>
                </div>
                <span
                  className={`w-12 h-7 rounded-full p-0.5 flex shrink-0 transition-colors ${
                    keepAwakeThermalLidClosed ? 'bg-emerald-500 justify-end' : 'bg-slate-300 dark:bg-white/15 justify-start'
                  }`}
                >
                  <span className="w-6 h-6 rounded-full bg-white shadow-xs" />
                </span>
              </button>

              <div className="rounded-xl bg-[#f5f6f8] dark:bg-[#181c26] p-3">
                <label className="block text-[12px] text-slate-500 dark:text-[#9ba3b4] mb-1">
                  Low-battery safety cutoff (% on battery)
                </label>
                <input
                  type="number"
                  inputMode="numeric"
                  min={5}
                  max={50}
                  value={keepAwakeMinBattery}
                  onChange={(e) => setKeepAwakeMinBattery(Number(e.target.value))}
                  className="w-full h-11 rounded-lg bg-white border border-slate-200/90 px-3 text-[16px] text-slate-950 dark:bg-[#090b0f] dark:border-white/[0.1] dark:text-white tabular-nums"
                />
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
        </div>
      </div>
    );
  }

  // Primary Host Overview (Zero Sub-Tabs!)
  return (
    <div className="flex-1 min-h-0 scroll-y-touch px-4 pt-1 pb-6 space-y-5">
      <div className="flex items-center justify-between px-0.5">
        <h2 className="text-[22px] font-bold tracking-tight text-slate-950 dark:text-[#f4f6fa]">Host</h2>
        <span className="text-[13px] font-medium text-slate-500 dark:text-[#9ba3b4]">
          {connected ? 'Connected' : 'Offline'}
        </span>
      </div>

      {/* Hero Mac Health Card */}
      <section className="rounded-[18px] bg-white border border-slate-200/70 dark:bg-[#12151c] dark:border-white/[0.07] p-4 space-y-3.5">
        <div className="flex items-baseline justify-between gap-2">
          <div>
            <div className="text-[15.5px] font-semibold text-slate-950 dark:text-[#f4f6fa]">Mac Health</div>
            <div className="text-[12.5px] text-slate-500 dark:text-[#9ba3b4] mt-0.5 tabular-nums">
              {health
                ? `${Math.round(((health.memoryTotalMb - health.memoryFreeMb) / 1024) * 10) / 10} GB of ${Math.round(health.memoryTotalMb / 1024)} GB · ${healthLevelLabel}`
                : 'Waiting for Mac telemetry…'}
            </div>
          </div>
          <button
            type="button"
            onClick={() => onChangeDrilldown('processes')}
            className="min-h-[44px] -my-2 px-1 text-[13px] font-semibold text-emerald-700 dark:text-emerald-400 flex items-center gap-0.5 shrink-0"
          >
            <span>Processes</span>
            <ChevronRight className="w-4 h-4" />
          </button>
        </div>

        <div className="h-2 w-full rounded-full bg-slate-100 dark:bg-[#1e2330] overflow-hidden">
          <div
            className={`h-full rounded-full transition-all duration-500 ${memBarColor}`}
            style={{ width: `${memUsedPct}%` }}
          />
        </div>

        <div className="grid grid-cols-3 gap-2 pt-0.5">
          <div>
            <div className="text-[12px] text-slate-400 dark:text-[#687182]">Processor</div>
            <div className="text-[15px] font-bold text-slate-950 dark:text-[#f4f6fa] tabular-nums mt-0.5">
              {health ? `${health.cpuPercent}%` : '—'}
            </div>
          </div>
          <div>
            <div className="text-[12px] text-slate-400 dark:text-[#687182]">Power</div>
            <div className="text-[15px] font-bold text-slate-950 dark:text-[#f4f6fa] tabular-nums mt-0.5 flex items-center gap-1">
              {health?.powerSource === 'battery' ? (
                <Battery className="w-4 h-4 text-amber-500 shrink-0" />
              ) : health?.powerSource === 'ac' ? (
                <Plug className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
              ) : null}
              <span className="truncate">
                {health?.batteryPercent !== null && health?.batteryPercent !== undefined
                  ? `${health.batteryPercent}%`
                  : health?.powerSource === 'ac'
                    ? 'Plugged'
                    : '—'}
              </span>
            </div>
          </div>
          <div>
            <div className="text-[12px] text-slate-400 dark:text-[#687182]">Steward</div>
            <div className="text-[15px] font-bold text-slate-950 dark:text-[#f4f6fa] tabular-nums mt-0.5">
              {health ? `${health.stewardRssMb + health.watchdogRssMb} MB` : '—'}
            </div>
          </div>
        </div>

        {visibleLatency && (
          <div
            data-testid="host-card-ping-row"
            className="pt-2.5 border-t border-slate-200/60 dark:border-white/[0.06] flex items-center justify-between gap-2"
          >
            <div className="flex items-center gap-2 min-w-0">
              <Activity
                className={`w-4 h-4 shrink-0 ${
                  isLatencyBad ? latencyToneClass : 'text-slate-400 dark:text-slate-500'
                }`}
              />
              <span className="text-[13px] font-medium text-slate-700 dark:text-slate-200 truncate">
                Tunnel Ping
              </span>
              {latencyBottleneckLabel && (
                <span className={`text-[12px] shrink-0 ${latencyToneClass}`}>
                  · {latencyBottleneckLabel}
                </span>
              )}
            </div>
            <div className="flex items-baseline gap-1.5 shrink-0 tabular-nums">
              <span
                className={`text-[13px] ${
                  isLatencyBad
                    ? latencyToneClass
                    : 'font-medium text-slate-600 dark:text-slate-300'
                }`}
              >
                {visibleLatency.rttMs}ms
              </span>
              <span className="text-[12px] text-slate-400 dark:text-[#687182]">
                <span
                  className={
                    isLatencyBad &&
                    (visibleLatency.bottleneck === 'network' || visibleLatency.bottleneck === 'both')
                      ? latencyToneClass
                      : undefined
                  }
                >
                  net {visibleLatency.networkMs}
                </span>
                {' · '}
                <span
                  className={
                    isLatencyBad &&
                    (visibleLatency.bottleneck === 'host' || visibleLatency.bottleneck === 'both')
                      ? latencyToneClass
                      : undefined
                  }
                >
                  host {visibleLatency.hostMs}
                </span>
              </span>
            </div>
          </div>
        )}

        {keepAwake && (
          <div className="pt-2.5 border-t border-slate-200/60 dark:border-white/[0.06] flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              {keepAwake.active ? (
                <Sun className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
              ) : keepAwake.mode === 'safety_released' ? (
                <AlertTriangle className="w-4 h-4 text-amber-500 shrink-0" />
              ) : (
                <Moon className="w-4 h-4 text-slate-400 dark:text-slate-500 shrink-0" />
              )}
              <span className="text-[13px] font-medium text-slate-700 dark:text-slate-200 truncate">
                {keepAwakeBadgeLabel}
              </span>
            </div>
            {keepAwake.thermalState && keepAwake.thermalState !== 'unknown' && (
              <span
                className={`text-[12px] font-medium capitalize shrink-0 ${
                  keepAwake.thermalState === 'critical' || keepAwake.thermalState === 'serious'
                    ? 'text-amber-600 dark:text-amber-400'
                    : 'text-slate-400 dark:text-[#687182]'
                }`}
              >
                {keepAwake.lidClosed ? 'Lid closed · ' : ''}
                {keepAwake.thermalState}
              </span>
            )}
          </div>
        )}
      </section>

      {/* Clean Grouped Drill-Downs */}
      <section className="rounded-[18px] bg-white border border-slate-200/70 dark:bg-[#12151c] dark:border-white/[0.07] divide-y divide-slate-200/60 dark:divide-white/[0.06] overflow-hidden">
        <button
          type="button"
          onClick={() => onChangeDrilldown('audit')}
          className="w-full min-h-[54px] px-4 py-3 flex items-center gap-3 text-left active:bg-slate-100/80 dark:active:bg-[#1a1f2b]"
        >
          <div className="w-8 h-8 rounded-lg bg-[#f5f6f8] dark:bg-[#181c26] text-slate-600 dark:text-slate-300 flex items-center justify-center shrink-0">
            <ScrollText className="w-4 h-4" />
          </div>
          <span className="text-[15px] font-medium text-slate-950 dark:text-[#f4f6fa] flex-1">Activity Log</span>
          <span className="text-[13px] text-slate-400 dark:text-[#687182] tabular-nums">
            {auditEntries.length > 0 ? `${auditEntries.length} events` : 'View'}
          </span>
          <ChevronRight className="w-4 h-4 text-slate-300 dark:text-[#4b5365] shrink-0" />
        </button>

        <button
          type="button"
          onClick={() => onChangeDrilldown('skills')}
          className="w-full min-h-[54px] px-4 py-3 flex items-center gap-3 text-left active:bg-slate-100/80 dark:active:bg-[#1a1f2b]"
        >
          <div className="w-8 h-8 rounded-lg bg-[#f5f6f8] dark:bg-[#181c26] text-slate-600 dark:text-slate-300 flex items-center justify-center shrink-0">
            <Sparkles className="w-4 h-4" />
          </div>
          <span className="text-[15px] font-medium text-slate-950 dark:text-[#f4f6fa] flex-1">Skills &amp; Memory</span>
          <span
            className={`text-[13px] tabular-nums ${
              pendingReviewCount > 0
                ? 'font-semibold text-amber-700 dark:text-amber-400'
                : 'text-slate-400 dark:text-[#687182]'
            }`}
          >
            {pendingReviewCount > 0
              ? `${pendingReviewCount} to review`
              : `${activeSkillCount} active`}
          </span>
          <ChevronRight className="w-4 h-4 text-slate-300 dark:text-[#4b5365] shrink-0" />
        </button>

        <button
          type="button"
          onClick={() => onChangeDrilldown('security')}
          className="w-full min-h-[54px] px-4 py-3 flex items-center gap-3 text-left active:bg-slate-100/80 dark:active:bg-[#1a1f2b]"
        >
          <div className="w-8 h-8 rounded-lg bg-[#f5f6f8] dark:bg-[#181c26] text-slate-600 dark:text-slate-300 flex items-center justify-center shrink-0">
            <Shield className="w-4 h-4" />
          </div>
          <span className="text-[15px] font-medium text-slate-950 dark:text-[#f4f6fa] flex-1">
            Security &amp; Alerts
          </span>
          <span className="text-[13px] text-slate-400 dark:text-[#687182]">Face ID</span>
          <ChevronRight className="w-4 h-4 text-slate-300 dark:text-[#4b5365] shrink-0" />
        </button>

        <button
          type="button"
          onClick={() => onChangeDrilldown('voice')}
          className="w-full min-h-[54px] px-4 py-3 flex items-center gap-3 text-left active:bg-slate-100/80 dark:active:bg-[#1a1f2b]"
        >
          <div className="w-8 h-8 rounded-lg bg-[#f5f6f8] dark:bg-[#181c26] text-slate-600 dark:text-slate-300 flex items-center justify-center shrink-0">
            <Mic className="w-4 h-4" />
          </div>
          <span className="text-[15px] font-medium text-slate-950 dark:text-[#f4f6fa] flex-1">Voice-to-Text</span>
          <span
            className={`text-[13px] truncate max-w-[140px] ${
              stt?.active
                ? 'font-semibold text-emerald-700 dark:text-emerald-400'
                : stt?.downloadingModelId
                  ? 'font-semibold text-amber-700 dark:text-amber-400'
                  : 'text-slate-400 dark:text-[#687182]'
            }`}
          >
            {stt?.downloadingModelId
              ? `${Math.round((stt.downloadProgress ?? 0) * 100)}%`
              : stt?.active
                ? stt.activeModelName || 'Active'
                : 'Not active'}
          </span>
          <ChevronRight className="w-4 h-4 text-slate-300 dark:text-[#4b5365] shrink-0" />
        </button>

        <button
          type="button"
          onClick={() => onChangeDrilldown('config')}
          className="w-full min-h-[54px] px-4 py-3 flex items-center gap-3 text-left active:bg-slate-100/80 dark:active:bg-[#1a1f2b]"
        >
          <div className="w-8 h-8 rounded-lg bg-[#f5f6f8] dark:bg-[#181c26] text-slate-600 dark:text-slate-300 flex items-center justify-center shrink-0">
            <Settings className="w-4 h-4" />
          </div>
          <span className="text-[15px] font-medium text-slate-950 dark:text-[#f4f6fa] flex-1">Model &amp; Host</span>
          <span className="text-[13px] text-slate-400 dark:text-[#687182]">
            {MODEL_LABELS[claudeModel] ?? claudeModel}
          </span>
          <ChevronRight className="w-4 h-4 text-slate-300 dark:text-[#4b5365] shrink-0" />
        </button>
      </section>

      {/* Everyday Preferences (Native Inline Toggles) */}
      <section className="space-y-2">
        <div className="px-1 text-[13px] font-semibold text-slate-500 dark:text-[#9ba3b4]">Preferences</div>
        <div className="rounded-[18px] bg-white border border-slate-200/70 dark:bg-[#12151c] dark:border-white/[0.07] divide-y divide-slate-200/60 dark:divide-white/[0.06] overflow-hidden">
          <button
            type="button"
            role="switch"
            aria-checked={keepAwakeEnabled}
            onClick={toggleKeepAwake}
            className="w-full min-h-[60px] px-4 py-3 flex items-center justify-between gap-3 text-left active:bg-slate-100/80 dark:active:bg-[#1a1f2b]"
          >
            <div className="min-w-0">
              <div className="text-[15px] font-medium text-slate-950 dark:text-[#f4f6fa]">Keep Mac Awake</div>
              <div className="text-[12.5px] text-slate-500 dark:text-[#9ba3b4] leading-snug">
                {keepAwakeSubtitle}
              </div>
            </div>
            <span
              className={`w-12 h-7 rounded-full p-0.5 flex shrink-0 transition-colors ${
                keepAwakeEnabled ? 'bg-emerald-500 justify-end' : 'bg-slate-300 dark:bg-white/15 justify-start'
              }`}
            >
              <span className="w-6 h-6 rounded-full bg-white shadow-xs" />
            </span>
          </button>

          <button
            type="button"
            role="switch"
            aria-checked={startupState === 'active'}
            onClick={toggleStartupActive}
            className="w-full min-h-[60px] px-4 py-3 flex items-center justify-between gap-3 text-left active:bg-slate-100/80 dark:active:bg-[#1a1f2b]"
          >
            <div className="min-w-0">
              <div className="text-[15px] font-medium text-slate-950 dark:text-[#f4f6fa]">Start Active After Reboot</div>
              <div className="text-[12.5px] text-slate-500 dark:text-[#9ba3b4]">
                {startupState === 'active' ? 'Starts ready to act on reboot' : 'Starts paused (read-only) on reboot'}
              </div>
            </div>
            <span
              className={`w-12 h-7 rounded-full p-0.5 flex shrink-0 transition-colors ${
                startupState === 'active' ? 'bg-emerald-500 justify-end' : 'bg-slate-300 dark:bg-white/15 justify-start'
              }`}
            >
              <span className="w-6 h-6 rounded-full bg-white shadow-xs" />
            </span>
          </button>

          <button
            type="button"
            onClick={() => router.openSheet({ kind: 'theme' })}
            className="w-full min-h-[54px] px-4 py-3 flex items-center justify-between gap-3 text-left active:bg-slate-100/80 dark:active:bg-[#1a1f2b]"
          >
            <span className="text-[15px] font-medium text-slate-950 dark:text-[#f4f6fa]">Appearance</span>
            <div className="flex items-center gap-1 text-[13px] text-slate-400 dark:text-[#687182]">
              <span>{appearanceLabel}</span>
              <ChevronRight className="w-4 h-4 text-slate-300 dark:text-[#4b5365]" />
            </div>
          </button>
        </div>
      </section>

      {/* Safely Separated Session & Danger Zone */}
      <section className="rounded-[18px] bg-white border border-slate-200/70 dark:bg-[#12151c] dark:border-white/[0.07] divide-y divide-slate-200/60 dark:divide-white/[0.06] overflow-hidden">
        <button
          type="button"
          onClick={() => void handleSignOut()}
          className="w-full min-h-[52px] px-4 py-3 flex items-center justify-center gap-2 text-[15px] font-medium text-slate-700 active:bg-slate-100/80 dark:text-slate-300 dark:active:bg-[#1a1f2b]"
        >
          <LogOut className="w-4 h-4" />
          <span>Sign Out on This Phone</span>
        </button>

        <button
          type="button"
          onClick={() => router.openSheet({ kind: 'quit-host' })}
          className="w-full min-h-[52px] px-4 py-3 flex items-center justify-center gap-2 text-[15px] font-semibold text-rose-600 active:bg-rose-50 dark:text-rose-400 dark:active:bg-rose-500/10"
        >
          <Power className="w-4 h-4" />
          <span>Quit Steward Host…</span>
        </button>
      </section>

      <ThemeSheet open={showThemeSheet} onClose={() => router.closeSheet()} />

      <ConfirmSheet
        open={showQuitConfirm}
        onClose={() => router.closeSheet()}
        onConfirm={() => void handleQuitConfirmed()}
        title="Quit Steward Host?"
        description="All remote access to your Mac will end immediately. You will need to reopen Steward on your Mac to reconnect."
        confirmLabel="Quit Steward Now"
        destructive
        busy={busy}
      />
    </div>
  );
});
SystemPanel.displayName = 'SystemPanel';
