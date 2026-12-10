import { useEffect, useRef } from 'react'
import type { Folder, Viewer } from './domain.ts'
import { folderOwnerSections } from './folder-display.ts'

export function FolderVisibility({ folders, names, viewer, hidden, setVisible, close }: {
  folders: Folder[]; names: Readonly<Record<string, string>>; viewer?: Viewer
  hidden(folder: Folder): boolean; setVisible(folder: Folder, visible: boolean): void; close(): void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => { dialog.current?.showModal() }, [])
  return <dialog ref={dialog} className="folder-editor" aria-labelledby="folder-visibility-title" onCancel={event => {
    event.preventDefault(); close()
  }}>
    <div className="folder-visibility">
      <h2 id="folder-visibility-title">显示分组</h2>
      <div className="folder-visibility-list">
        {folderOwnerSections(folders, names, viewer).map(section => <div key={section.owner} role="group" aria-label={section.label}>
          {viewer && <small aria-hidden="true">{section.label}</small>}
          {section.folders.map(folder => <label key={folder.id}>
            <input type="checkbox" checked={!hidden(folder)} onChange={event => setVisible(folder, event.currentTarget.checked)} />{folder.name}
          </label>)}
        </div>)}
      </div>
      <div className="folder-editor-actions"><button type="button" onClick={close}>完成</button></div>
    </div>
  </dialog>
}
