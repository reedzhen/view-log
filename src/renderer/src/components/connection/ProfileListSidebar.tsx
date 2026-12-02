import { Folder, HardDrives, Plus, Trash } from '@phosphor-icons/react'
import { formatLogDirsSummary, type ServerProfile } from '../../../../shared/types'
import { useI18n } from '../../i18n'
import { ConfirmDeleteButtons, useConfirmDelete } from '../SlideOverDrawer'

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
  const { confirmDeleteId, setConfirmDeleteId } = useConfirmDelete()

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
                      <Folder size={14} weight={iconWeight} className={iconClass} />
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
                    title={p.mode === 'local' ? p.logDirs.join('\n') : undefined}
                    className={`mt-0.5 truncate pl-[22px] font-mono text-[10.5px] ${
                      selected ? 'text-[var(--vl-text-muted)]' : 'text-[var(--vl-text-dim)]'
                    }`}
                  >
                    {p.mode === 'local'
                      ? formatLogDirsSummary(p.logDirs)
                      : `${p.username}@${p.host}${p.jumpHost?.enabled ? ` · ${t('conn.jumpBadge')}` : ''}`}
                  </p>
                </div>
                {confirming ? (
                  <div className="ml-1">
                    <ConfirmDeleteButtons
                      compact
                      onConfirm={() => {
                        setConfirmDeleteId(null)
                        onDelete(p.id)
                      }}
                      onCancel={() => setConfirmDeleteId(null)}
                    />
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
