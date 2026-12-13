import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { deploymentService } from '../../services/deploymentService';
import type { DeployTarget, ManagedStatus } from '../../services/deploymentService';
import { vmService } from '../../services/vmService';
import type { VMConnection } from '../../services/vmService';

interface Props {
  onClose: () => void;
  /** Called with the chosen target. The modal closes itself when this resolves or throws. */
  onConfirm: (target: DeployTarget) => void | Promise<void>;
}

/** Ask where to deploy: CloudOne hosting or the user's own EC2 VM. */
export default function DeployTargetModal({ onClose, onConfirm }: Props) {
  const [managed, setManaged] = useState<ManagedStatus | null>(null);
  const [vm, setVm] = useState<VMConnection | null>(null);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<DeployTarget | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      deploymentService.getManagedStatus().catch((): ManagedStatus => ({ configured: false, domain: null })),
      vmService.getStatus().catch(() => null),
    ]).then(([m, v]) => {
      if (cancelled) return;
      setManaged(m);
      setVm(v);
      const vmReady = v?.status === 'connected';
      setSelected(m.configured ? 'managed' : vmReady ? 'vm' : null);
      setLoading(false);
    });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    function onKey(e: KeyboardEvent) { if (e.key === 'Escape' && !submitting) onClose(); }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, submitting]);

  const managedReady = !!managed?.configured;
  const vmReady = vm?.status === 'connected';

  async function handleDeploy() {
    if (!selected) return;
    setSubmitting(true);
    try {
      await onConfirm(selected);
    } finally {
      setSubmitting(false);
      onClose();
    }
  }

  return (
    <div
      className="fixed inset-0 bg-black/70 flex items-center justify-center z-50 p-4"
      onClick={(e) => e.target === e.currentTarget && !submitting && onClose()}
    >
      <div role="dialog" aria-modal="true" aria-labelledby="deploy-target-title"
        className="bg-black border border-neutral-800 rounded-lg w-full max-w-md text-white">
        <div className="flex items-center justify-between px-6 py-4 border-b border-neutral-800">
          <h2 id="deploy-target-title" className="font-semibold">Where do you want to deploy?</h2>
          <button onClick={onClose} disabled={submitting}
            className="text-neutral-500 hover:text-white transition-colors text-xl leading-none disabled:opacity-50"
            aria-label="Close">
            ×
          </button>
        </div>

        <div className="px-6 py-5 space-y-3">
          {loading ? (
            <p className="text-sm text-neutral-500 py-6 text-center">Checking available targets…</p>
          ) : (
            <div className="space-y-3" role="radiogroup" aria-label="Deploy target">
              <OptionCard
                title="CloudOne hosting"
                badge="Recommended"
                subtitle={`We build and host it for you. Live at https://<app>.${managed?.domain ?? '<domain>'}`}
                disabledText={managedReady ? null : 'Not configured yet'}
                selected={selected === 'managed'}
                onSelect={() => setSelected('managed')}
              />
              <OptionCard
                title="My EC2 VM"
                subtitle={vm && vmReady ? `Deploy to the server you connected in Settings (${vm.host})` : 'Deploy to the server you connected in Settings'}
                disabledText={vmReady ? null : 'Connect a VM in Settings'}
                disabledLink={vmReady ? undefined : '/settings'}
                selected={selected === 'vm'}
                onSelect={() => setSelected('vm')}
              />
              {!managedReady && !vmReady && (
                <p className="text-xs text-neutral-500">No deploy target is available yet.</p>
              )}
            </div>
          )}

          <div className="flex gap-3 pt-2">
            <button type="button" onClick={onClose} disabled={submitting}
              className="flex-1 border border-neutral-800 hover:bg-neutral-900 text-neutral-300 text-sm py-2 rounded-md transition-colors disabled:opacity-50">
              Cancel
            </button>
            <button type="button" onClick={handleDeploy} disabled={!selected || submitting || loading}
              className="flex-1 bg-white text-black hover:bg-neutral-200 disabled:opacity-50 disabled:cursor-not-allowed text-sm font-medium py-2 rounded-md transition-colors">
              {submitting ? 'Starting…' : 'Deploy'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function OptionCard(props: {
  title: string;
  subtitle: string;
  badge?: string;
  disabledText: string | null;
  disabledLink?: string;
  selected: boolean;
  onSelect: () => void;
}) {
  const disabled = props.disabledText !== null;
  return (
    <div
      role="radio"
      aria-checked={props.selected && !disabled}
      aria-disabled={disabled}
      tabIndex={disabled ? -1 : 0}
      onClick={() => { if (!disabled) props.onSelect(); }}
      onKeyDown={(e) => {
        if (!disabled && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); props.onSelect(); }
      }}
      className={`w-full text-left rounded-md border px-4 py-3 transition-colors outline-none focus-visible:border-neutral-400 ${
        disabled
          ? 'border-neutral-900 opacity-60 cursor-not-allowed'
          : props.selected
            ? 'border-white bg-neutral-900'
            : 'border-neutral-800 hover:border-neutral-600'
      }`}
    >
      <div className="flex items-center gap-2">
        <span className={`w-3.5 h-3.5 rounded-full border flex-shrink-0 ${
          props.selected && !disabled ? 'border-white bg-white shadow-[inset_0_0_0_3px_black]' : 'border-neutral-600'
        }`} />
        <span className="text-sm font-medium">{props.title}</span>
        {props.badge && (
          <span className="text-[10px] uppercase tracking-wide px-1.5 py-0.5 rounded border border-emerald-800 text-emerald-300">
            {props.badge}
          </span>
        )}
      </div>
      <p className="text-xs text-neutral-400 mt-1 ml-6 break-words">{props.subtitle}</p>
      {disabled && (
        <p className="text-xs text-amber-300/80 mt-1 ml-6">
          {props.disabledLink
            ? <Link to={props.disabledLink} className="underline hover:text-amber-200 cursor-pointer" onClick={(e) => e.stopPropagation()}>{props.disabledText}</Link>
            : props.disabledText}
        </p>
      )}
    </div>
  );
}
