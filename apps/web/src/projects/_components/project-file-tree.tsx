"use client";

import { memo, useMemo, useState } from "react";
import { tv } from "tailwind-variants";

import { Button } from "#src/components/ui/button.tsx";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import {
  ContextMenuItem,
  ContextMenuPopup,
  ContextMenuPortal,
  ContextMenuPositioner,
  ContextMenuRoot,
  ContextMenuSeparator,
  ContextMenuTrigger
} from "#src/components/ui/context-menu.tsx";
import { StudioFileIcon, StudioIcon } from "@/projects/studio/_components/studio-icon.tsx";
import { carriesOsFiles, collectDroppedFiles } from "#src/projects/_utils/dropped-files.ts";
import type { ProjectUploadCandidate } from "#src/projects/_utils/project-file-import.ts";
import type { RuntimeWorkspaceFile } from "#src/runtime/runtime-adapter.ts";

const treeStyles = tv({
  slots: {
    root: "m-0 grid list-none gap-px p-0",
    children: "m-0 ml-4 grid list-none gap-px border-l border-muted-border p-0",
    row: "flex min-h-7 w-full items-center justify-start gap-1.5 rounded-sm border-0 px-1 text-left text-xs font-normal text-muted-foreground hover:text-foreground aria-[current=page]:bg-selected aria-[current=page]:font-medium aria-[current=page]:text-foreground focus-visible:ring-inset focus-visible:ring-offset-0 max-[48rem]:min-h-10 pointer-coarse:min-h-11 pointer-coarse:select-none"
  }
})();
const rowClass = treeStyles.row();
const childrenClass = treeStyles.children();

interface FileNode {
  readonly file: RuntimeWorkspaceFile;
  readonly type: "file";
}

interface DirectoryNode {
  readonly children: readonly TreeNode[];
  readonly name: string;
  readonly path: string;
  readonly type: "directory";
}

type TreeNode = DirectoryNode | FileNode;

interface Props {
  readonly canWrite: boolean;
  readonly dirtyPaths: ReadonlySet<string>;
  readonly directories: readonly string[];
  readonly files: readonly RuntimeWorkspaceFile[];
  readonly onCopyPath: (path: string) => void;
  readonly onCreateDirectory: (directoryPath: string) => void;
  readonly onCreateInDirectory: (directoryPath: string) => void;
  readonly onDelete: (path: string) => void;
  /** Files dragged in from the operating system; the promise rejects with a user-facing error. */
  readonly onDropFiles: (targetDirectory: string, candidates: Promise<readonly ProjectUploadCandidate[]>) => void;
  readonly onMove: (from: string, targetDirectory: string) => void;
  readonly onOpenInSplit: (path: string) => void;
  readonly onPin: (path: string) => void;
  readonly onRename: (path: string) => void;
  readonly onUploadInDirectory: (directoryPath: string) => void;
  readonly onSelect: (path: string) => void;
  readonly selectedPath?: string | undefined;
  /**
   * A touch screen opens the row menu with a long press. Rows are not draggable there: iOS lifts a
   * draggable element on long press, which would take the press from the menu.
   */
  readonly touch?: boolean | undefined;
}

export const ProjectFileTree = memo(function ProjectFileTree({
  canWrite,
  directories,
  dirtyPaths,
  files,
  onCopyPath,
  onCreateDirectory,
  onCreateInDirectory,
  onDelete,
  onDropFiles,
  onMove,
  onOpenInSplit,
  onPin,
  onRename,
  onSelect,
  onUploadInDirectory,
  selectedPath,
  touch = false
}: Props) {
  const tree = useMemo(() => buildTree(files, directories), [directories, files]);
  const [collapsedPaths, setCollapsedPaths] = useState<ReadonlySet<string>>(() => new Set());

  const toggleDirectory = (path: string) => {
    setCollapsedPaths((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const shared: SharedTreeProps = {
    canDrag: canWrite && !touch,
    canWrite,
    collapsedPaths,
    dirtyPaths,
    onCopyPath,
    onCreateDirectory,
    onCreateInDirectory,
    onDelete,
    onDropFiles,
    onMove,
    onOpenInSplit,
    onPin,
    onRename,
    onSelect,
    onUploadInDirectory,
    selectedPath,
    toggleDirectory
  };
  return (
    <ul
      className={treeStyles.root()}
      onDragOver={(event) => allowDrop(event, canWrite)}
      onDrop={(event) => dropOnDirectory(event, "", shared)}
    >
      {tree.map((node) => (
        <TreeItem key={nodePath(node)} node={node} shared={shared} />
      ))}
    </ul>
  );
});

type SharedTreeProps = Omit<Props, "directories" | "files" | "touch"> & {
  readonly canDrag: boolean;
  readonly collapsedPaths: ReadonlySet<string>;
  readonly toggleDirectory: (path: string) => void;
};

function nodePath(node: TreeNode): string {
  return node.type === "file" ? node.file.path : node.path;
}

function TreeItem({ node, shared }: Readonly<{ node: TreeNode; shared: SharedTreeProps }>) {
  return node.type === "file" ? (
    <FileTreeItem node={node} {...shared} />
  ) : (
    <DirectoryTreeItem node={node} shared={shared} />
  );
}

function FileTreeItem({ node, ...shared }: SharedTreeProps & { readonly node: FileNode }) {
  const {
    canDrag,
    canWrite,
    dirtyPaths,
    onCopyPath,
    onDelete,
    onOpenInSplit,
    onPin,
    onRename,
    onSelect,
    selectedPath
  } = shared;
  const { name, path, kind } = node.file;
  const m = useMessages().projectPanels.fileTree;
  const parentDirectory = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
  return (
    <li>
      <ContextMenuRoot>
        <ContextMenuTrigger className="block w-full text-left">
          <Button
            className={rowClass}
            type="button"
            variant="ghost"
            size="sm"
            title={path}
            aria-current={selectedPath === path ? "page" : undefined}
            draggable={canDrag}
            onDragStart={(event) => event.dataTransfer.setData("text/plain", path)}
            onDragOver={(event) => {
              if (carriesOsFiles(event.dataTransfer)) allowDrop(event, canWrite);
            }}
            onDrop={(event) => dropOnDirectory(event, parentDirectory, shared)}
            onClick={() => onSelect(node.file.path)}
            onDoubleClick={() => onPin(node.file.path)}
          >
            <span className="size-4 shrink-0" aria-hidden="true" />
            <StudioFileIcon path={path} />
            <span className="min-w-0 flex-1 truncate">{name}</span>
            {dirtyPaths.has(node.file.path) ? (
              <span className="size-2 shrink-0 rounded-full bg-warning" role="img" aria-label={m.unsaved} />
            ) : null}
          </Button>
        </ContextMenuTrigger>
        <ContextMenuPortal>
          <ContextMenuPositioner>
            <ContextMenuPopup className="w-56">
              <ContextMenuItem onClick={() => onPin(path)}>
                <StudioIcon name="files" />
                <span>{m.open}</span>
              </ContextMenuItem>
              <ContextMenuItem disabled={kind !== "text"} onClick={() => onOpenInSplit(path)}>
                <StudioIcon name="split" />
                <span>{m.openInSplit}</span>
              </ContextMenuItem>
              <ContextMenuItem onClick={() => onCopyPath(path)}>
                <StudioIcon name="copy" />
                <span>{m.copyPath}</span>
              </ContextMenuItem>
              <ContextMenuItem disabled={!canWrite} onClick={() => onRename(path)}>
                <StudioIcon name="rename" />
                <span>{m.rename}</span>
              </ContextMenuItem>
              <ContextMenuSeparator />
              <ContextMenuItem className="text-danger" disabled={!canWrite} onClick={() => onDelete(path)}>
                <StudioIcon name="trash" />
                <span>{m.delete}</span>
              </ContextMenuItem>
            </ContextMenuPopup>
          </ContextMenuPositioner>
        </ContextMenuPortal>
      </ContextMenuRoot>
    </li>
  );
}

function DirectoryTreeItem({ node, shared }: Readonly<{ node: DirectoryNode; shared: SharedTreeProps }>) {
  const {
    canDrag,
    canWrite,
    collapsedPaths,
    onCopyPath,
    onCreateDirectory,
    onCreateInDirectory,
    onDelete,
    onUploadInDirectory,
    toggleDirectory
  } = shared;
  const collapsed = collapsedPaths.has(node.path);
  const m = useMessages().projectPanels.fileTree;
  return (
    <li>
      <ContextMenuRoot>
        <ContextMenuTrigger className="block w-full text-left">
          <Button
            className={rowClass}
            type="button"
            variant="ghost"
            size="sm"
            aria-expanded={!collapsed}
            draggable={canDrag}
            onDragStart={(event) => event.dataTransfer.setData("text/plain", node.path)}
            onDragOver={(event) => allowDrop(event, canWrite)}
            onDrop={(event) => dropOnDirectory(event, node.path, shared)}
            onClick={() => toggleDirectory(node.path)}
          >
            <StudioIcon name={collapsed ? "chevronRight" : "chevronDown"} />
            <StudioIcon className="size-4 shrink-0 text-subtle-foreground" name="folder" />
            <span className="truncate">{node.name}</span>
          </Button>
        </ContextMenuTrigger>
        <ContextMenuPortal>
          <ContextMenuPositioner>
            <ContextMenuPopup className="w-56">
              <ContextMenuItem disabled={!canWrite} onClick={() => onCreateInDirectory(node.path)}>
                <StudioIcon name="newFile" />
                <span>{m.newFileHere}</span>
              </ContextMenuItem>
              <ContextMenuItem disabled={!canWrite} onClick={() => onCreateDirectory(node.path)}>
                <StudioIcon name="newFolder" />
                <span>{m.newFolderHere}</span>
              </ContextMenuItem>
              <ContextMenuItem disabled={!canWrite} onClick={() => onUploadInDirectory(node.path)}>
                <StudioIcon name="upload" />
                <span>{m.uploadHere}</span>
              </ContextMenuItem>
              <ContextMenuItem onClick={() => onCopyPath(node.path)}>
                <StudioIcon name="copy" />
                <span>{m.copyPath}</span>
              </ContextMenuItem>
              <ContextMenuSeparator />
              <ContextMenuItem className="text-danger" disabled={!canWrite} onClick={() => onDelete(node.path)}>
                <StudioIcon name="trash" />
                <span>{m.delete}</span>
              </ContextMenuItem>
            </ContextMenuPopup>
          </ContextMenuPositioner>
        </ContextMenuPortal>
      </ContextMenuRoot>
      {collapsed ? null : (
        <ul className={childrenClass}>
          {node.children.map((child) => (
            <TreeItem key={nodePath(child)} node={child} shared={shared} />
          ))}
        </ul>
      )}
    </li>
  );
}

interface TreeDragEvent {
  readonly dataTransfer: DataTransfer;
  preventDefault(): void;
  stopPropagation(): void;
}

/** Always takes the drop, so a file dropped on a read-only tree is not opened by the browser instead. */
function allowDrop(event: TreeDragEvent, canWrite: boolean): void {
  event.preventDefault();
  if (carriesOsFiles(event.dataTransfer)) {
    event.stopPropagation();
    event.dataTransfer.dropEffect = canWrite ? "copy" : "none";
  }
}

function dropOnDirectory(
  event: TreeDragEvent,
  targetDirectory: string,
  { canWrite, onDropFiles, onMove }: Pick<SharedTreeProps, "canWrite" | "onDropFiles" | "onMove">
): void {
  event.preventDefault();
  event.stopPropagation();
  if (carriesOsFiles(event.dataTransfer)) {
    if (canWrite) onDropFiles(targetDirectory, collectDroppedFiles(event.dataTransfer));
    return;
  }
  const from = event.dataTransfer.getData("text/plain");
  if (!from || from === targetDirectory || targetDirectory.startsWith(`${from}/`)) return;
  onMove(from, targetDirectory);
}

function buildTree(files: readonly RuntimeWorkspaceFile[], directories: readonly string[]): readonly TreeNode[] {
  const root: MutableDirectory = { directories: new Map(), files: [] };
  for (const directory of directories) {
    let current = root;
    for (const segment of directory.split("/")) {
      let child = current.directories.get(segment);
      if (!child) {
        child = { directories: new Map(), files: [] };
        current.directories.set(segment, child);
      }
      current = child;
    }
  }
  for (const file of files) {
    const segments = file.path.split("/");
    let directory = root;
    for (const segment of segments.slice(0, -1)) {
      let child = directory.directories.get(segment);
      if (!child) {
        child = { directories: new Map(), files: [] };
        directory.directories.set(segment, child);
      }
      directory = child;
    }
    directory.files.push(file);
  }
  return materializeDirectory(root);
}

interface MutableDirectory {
  readonly directories: Map<string, MutableDirectory>;
  readonly files: RuntimeWorkspaceFile[];
}

function materializeDirectory(directory: MutableDirectory, parent = ""): readonly TreeNode[] {
  const directories: DirectoryNode[] = [...directory.directories.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, child]) => {
      const path = parent ? `${parent}/${name}` : name;
      return { children: materializeDirectory(child, path), name, path, type: "directory" };
    });
  const files: FileNode[] = [...directory.files]
    .sort((left, right) => left.name.localeCompare(right.name))
    .map((file) => ({ file, type: "file" }));
  return [...directories, ...files];
}
