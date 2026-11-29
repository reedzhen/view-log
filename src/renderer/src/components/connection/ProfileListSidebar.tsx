import { useEffect, useState } from 'react'
import { FolderOpen, HardDrives, Key, Plus, Trash } from '@phosphor-icons/react'
import type { ServerProfile } from '../../../../shared/types'
import { useI18n } from '../../i18n'

interface ProfileListSidebarProps {
  profiles: ServerProfile[]
  selectedId?: string
  onNew: () => void
  onSelect: (profile: ServerProfile) => void
  onDelete: (id: string) => void
}

export function ProfileListSidebar({
  profiles,
  selectedId,
  onNew,
  onSelect,
  onDelete
}: ProfileListSidebarProps): React.JSX.Element {
  const { t } = useI18n()
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)

  useEffect(() => {
    if (!confirmDeleteId) return
    const timer = window.setTimeout(() => setConfirmDeleteId(null), 3500)
    return () => window.clearTimeout(timer)
  }, [confirmDeleteId])

  return (
    <aside className="flex min-h-0 w-[184px] shrink-0 flex-col border-r border-[var(--vl-border)] bg-[var(--vl-surface)] p-3 sm:w-[224px]">
      <div className="flex shrink-0 items-center justify-between px-2.5 pt-1 pb-2.5">
        <span className="text-[11px] font-medium text-[var(--vl-text-dim)]">
          {t('conn.savedProfiles')}
        </span>
        <button
          type="button"
          onClick={onNew}
          title={t('conn.newConnection')}
          className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--vl-text-muted)] transition hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]"
        >
          <Plus size={13} weight="bold" />
        </button>
      </div>

      <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto">
        {profiles.length === 0 ? (
          <div className="px-2.5 py-8 text-center text-xs text-[var(--vl-text-dim)]">
            {t('conn.noProfiles')}
          </div>
        ) : (
          profiles.map((p) => {
            const selected = selectedId === p.id
            const confirming = confirmDeleteId === p.id
            const iconClass = `shrink-0 ${selected ? 'text-[var(--vl-accent-text)]' : 'opacity-80'}`
            const iconWeight = selected ? 'fill' : 'regular'
            return (
              <div
                key={p.id}
                onClick={() => {
                  if (!confirming) onSelect(p)
                }}
                className={`group flex cursor-pointer items-center justify-between rounded-lg px-2.5 py-2 transition ${
                  selected
                    ? 'bg-[var(--vl-surface-2)] text-[var(--vl-text)]'
                    : 'text-[var(--vl-text-muted)] hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]'
                }`}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    {p.mode === 'local' ? (
                      <FolderOpen size={14} weight={iconWeight} className={iconClass} />
                    ) : p.authType === 'privateKey' ? (
                      <Key size={14} weight={iconWeight} className={iconClass} />
                    ) : (
                      <HardDrives size={14} weight={iconWeight} className={iconClass} />
                    )}
                    <span
                      className={`truncate text-[12.5px] ${
                        selected ? 'font-medium text-[var(--vl-text)]' : ''
                      }`}
                    >
                      {p.name}
                    </span>
                  </div>
                  <p
                    className={`mt-0.5 truncate pl-[22px] font-mono text-[10.5px] ${
                      selected ? 'text-[var(--vl-text-muted)]' : 'text-[var(--vl-text-dim)]'
                    }`}
                  >
                    {p.mode === 'local'
                      ? p.logDir
                      : `${p.username}@${p.host}${p.jumpHost?.enabled ? ` · ${t('conn.jumpBadge')}` : ''}`}
                  </p>
                </div>
                {confirming ? (
                  <div
                    className="ml-1 flex shrink-0 items-center gap-1"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        setConfirmDeleteId(null)
                        onDelete(p.id)
                      }}
                      className="rounded-md px-1.5 py-0.5 text-[10px] font-medium text-white transition hover:opacity-90"
                      style={{ backgroundColor: 'var(--vl-erro)' }}
                    >
                      {t('welcome.confirmDelete')}
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmDeleteId(null)}
                      className="rounded-md border border-[var(--vl-border)] px-1.5 py-0.5 text-[10px] text-[var(--vl-text-secondary)] hover:bg-[var(--vl-hover)]"
                    >
                      {t('welcome.cancelDelete')}
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation()
                      setConfirmDeleteId(p.id)
                    }}
                    title={t('conn.delete')}
                    className="ml-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--vl-text-muted)] opacity-0 transition group-hover:opacity-100 hover:bg-[var(--vl-erro-bg)] hover:text-[var(--vl-erro)]"
                  >
                    <Trash size={12} />
                  </button>
                )}
              </div>
            )
          })
        )}
      </div>
    </aside>
  )
}
