/** The menus about folders that several places offer: where to move a note, and what can be done with a folder. */
import { FileText, Folder as FolderIcon, FolderInput, FolderPlus, Inbox, Pencil, Plus, Trash2 } from 'lucide-react';
import { createFolder, createNote, deleteFolder, folderDescendants, moveFolder, renameFolder, toastError, useApp } from '../lib/store';
import type { Folder } from '../lib/types';
import type { MenuItem } from './ui';

/** How far in from the edge a folder in a menu steps: past this, its name would have no room. */
const MAX_INDENT = 6;

/** The folders in each folder (null: the top level, where one whose own folder is missing goes too), as the sidebar orders them. */
export function folderChildren(folders: Folder[]): Map<string | null, Folder[]> {
  const ids = new Set(folders.map((f) => f.id));
  const children = new Map<string | null, Folder[]>();
  for (const f of folders) {
    const parent = f.parent_id && ids.has(f.parent_id) ? f.parent_id : null;
    const list = children.get(parent) ?? [];
    list.push(f);
    children.set(parent, list);
  }
  for (const list of children.values()) list.sort((a, b) => a.sort - b.sort || a.name.localeCompare(b.name));
  return children;
}

/** Every folder as a menu item, subfolders stepped in under theirs; those `skip` names (and what's in them) left out. */
function folderItems(folders: Folder[], current: string | null | undefined, onPick: (id: string) => void, skip?: Set<string>): MenuItem[] {
  const children = folderChildren(folders);
  const items: MenuItem[] = [];
  const walk = (parent: string | null, depth: number) => {
    for (const f of children.get(parent) ?? []) {
      if (skip?.has(f.id)) continue;
      items.push({ label: f.name, icon: <FolderIcon size={15} />, indent: Math.min(depth, MAX_INDENT), checked: current === f.id, onSelect: () => onPick(f.id) });
      walk(f.id, depth + 1);
    }
  };
  walk(null, 0);
  return items;
}

/** Where a note can go: no folder, any of them (the one it's in ticked), or a new one. */
export function moveToItems(folders: Folder[], current: string | null, onPick: (id: string | null) => void): MenuItem[] {
  return [
    { label: 'No folder', icon: <FileText size={15} />, checked: !current, onSelect: () => onPick(null) },
    ...folderItems(folders, current, onPick),
    { separator: true },
    {
      label: 'New folder…',
      icon: <FolderPlus size={15} />,
      onSelect: async () => {
        const made = await createFolder(null);
        if (made) onPick(made.id);
      },
    },
  ];
}

/** "Move to folder…", opening where a note can go in its menu's place. */
export function moveToMenu(folders: Folder[], current: string | null, onPick: (id: string | null) => void): MenuItem {
  return { label: 'Move to folder…', icon: <FolderInput size={15} />, items: () => moveToItems(folders, current, onPick) };
}

/** What can be done with a folder: from its ⋯ or a right-click in the sidebar, and from its list's header. */
export function folderOptions(folder: Folder, opts: { onSubfolder?: () => void } = {}): MenuItem[] {
  return [
    { label: 'New note here', icon: <Plus size={15} />, onSelect: () => void createNote({ folder_id: folder.id }).catch(toastError) },
    {
      label: 'New subfolder',
      icon: <FolderPlus size={15} />,
      onSelect: async () => {
        if (await createFolder(folder.id)) opts.onSubfolder?.();
      },
    },
    { label: 'Rename', icon: <Pencil size={15} />, onSelect: () => void renameFolder(folder) },
    {
      label: 'Move folder to…',
      icon: <FolderInput size={15} />,
      items: () => {
        const { folders } = useApp.getState();
        return [
          { label: 'Top level', icon: <Inbox size={15} />, checked: !folder.parent_id, onSelect: () => void moveFolder(folder, null) },
          // Not into itself, or a folder in it.
          ...folderItems(folders, folder.parent_id, (id) => void moveFolder(folder, id), folderDescendants(folders, folder.id)),
        ];
      },
    },
    { separator: true },
    { label: 'Delete folder', icon: <Trash2 size={15} />, danger: true, onSelect: () => void deleteFolder(folder) },
  ];
}
