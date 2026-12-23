import { defineMessages } from "#src/i18n/define-messages.ts";

/** Git changes, branches, pull/merge requests and history comparison. */
export const gitWorkflow = defineMessages(
  {
    changes: {
      title: "변경 사항",
      refresh: "새로고침",
      baseFallback: "서버 저장본과 마지막으로 맞춘 커밋을 비교합니다.",
      comparing: "변경 사항을 비교하는 중…",
      savedOnly: "Studio에서 서버에 저장한 내용만 비교합니다. 브라우저에만 있는 초안은 먼저 서버에 저장하세요.",
      empty: "서버 저장본이 마지막 동기화 커밋과 같습니다.",
      lastSyncedCommit: "마지막 동기화 커밋",
      serverSave: "서버 저장본",
      switchConfirm: "변경을 버리고 전환",
      switchDescription:
        "서버 저장본에 커밋하지 않은 변경 {count}개가 있습니다. 전환하면 서버 저장본이 {branch} 브랜치의 파일로 바뀝니다. 지금 상태는 버전 기록의 복구 지점에 남으며, 남기려면 먼저 새 브랜치로 커밋하세요.",
      switchTitle: "{branch} 브랜치로 전환할까요?",
      revertConfirm: "되돌리기",
      revertDescription:
        "서버 저장본의 이 파일을 마지막 동기화 커밋 상태로 바꿉니다. 지금 상태는 버전 기록의 복구 지점에 남습니다. Studio에 열린 브라우저 초안은 바뀌지 않습니다.",
      revertTitle: "{path} 파일을 되돌릴까요?"
    },
    branches: {
      title: "브랜치",
      description:
        "다른 브랜치로 전환하면 서버 저장본이 그 브랜치의 파일로 바뀝니다. 커밋하지 않은 변경이 있으면 먼저 확인을 받습니다.",
      loading: "브랜치를 불러오는 중…",
      newBranchDescription: "{branch} 브랜치의 마지막 동기화 커밋에서 새 브랜치를 만듭니다.",
      newBranchName: "새 브랜치 이름",
      checkout: "만든 뒤 이 브랜치에 연결",
      create: "브랜치 만들기",
      emptyTitle: "브랜치가 없습니다",
      emptyBody: "원격 저장소에서 브랜치를 찾지 못했습니다.",
      listLabel: "원격 브랜치",
      linked: "연결됨",
      switch: "전환"
    },
    pullRequests: {
      description: "{branch} 브랜치에 반영한 커밋으로 {noun}를 엽니다. 내 Git 계정 토큰으로 요청합니다.",
      listLabel: "{noun} 목록",
      closed: "닫힘",
      merged: "병합됨",
      open: "열림",
      readOnly: "이 Git 서비스는 읽기 전용으로 등록되어 있어 {noun}를 열 수 없습니다.",
      noTargets: "합칠 대상이 될 다른 브랜치가 없습니다. 먼저 브랜치를 만들어 커밋을 반영하세요.",
      targetBranch: "합칠 대상 브랜치",
      title: "제목",
      body: "설명",
      submit: "{noun} 열기"
    },
    results: {
      switchedDiscarded: "{branch} 브랜치로 전환했습니다. 이전 서버 저장본은 버전 기록의 복구 지점에 남아 있습니다.",
      switched: "{branch} 브랜치로 전환했습니다. Studio를 다시 열면 이 브랜치의 파일로 작업합니다.",
      checkInput: "입력값을 확인하세요.",
      branchCreatedLinked: "{branch} 브랜치를 만들고 이 프로젝트를 그 브랜치에 연결했습니다.",
      branchCreated: "{branch} 브랜치를 만들었습니다.",
      reverted: "{path} 파일을 마지막 동기화 커밋 상태로 되돌렸습니다. 이전 서버 저장본은 복구 지점에 남아 있습니다.",
      pullRequestOpened: "#{number} 요청을 열었습니다."
    },
    diff: {
      added: "추가",
      deleted: "삭제",
      modified: "수정",
      binaryUnreadable: "바이너리 파일이라 줄 단위로 비교할 수 없습니다.",
      tooLarge: "파일이 256 KiB보다 커서 이 화면에서는 비교하지 않습니다.",
      noChanges: "변경된 파일이 없습니다.",
      summary: "파일 {count}개 변경 · {parts}",
      summaryPart: "{label} {count}",
      baseGit: "{branch} 브랜치의 마지막 동기화 커밋 {sha}과 서버 저장본을 비교합니다.",
      baseVersion: "마지막 버전 “{name}”과 서버 저장본을 비교합니다.",
      baseNone: "아직 비교할 기준이 없습니다. 버전을 만들거나 Git 저장소를 연결하면 변경 사항을 볼 수 있습니다.",
      failureNotFound: "비교할 파일이나 기록을 찾을 수 없습니다. 목록을 새로고침하세요.",
      failureConflict: "그 사이 서버 저장본이 바뀌었습니다. 목록을 새로고침한 뒤 다시 시도하세요.",
      failureRemoteChanged: "원격 저장소가 변경되었습니다. 변경사항을 가져온 뒤 다시 비교하세요.",
      failureForbidden: "현재 권한으로 변경 사항을 볼 수 없습니다.",
      failureTooLarge: "프로젝트가 커서 비교하지 못했습니다.",
      failureGeneric: "변경 사항을 불러오지 못했습니다. 잠시 후 다시 시도하세요.",
      preparing: "비교 화면을 준비하는 중…",
      sideBySide: "나란히",
      inline: "한 줄로",
      emptyTitle: "변경된 파일이 없습니다",
      fileList: "변경된 파일",
      binary: "바이너리",
      selectFile: "파일을 선택하면 줄 단위 차이를 보여 줍니다.",
      fileCompare: "{path} 비교",
      layout: "비교 방식",
      revertFile: "이 파일 되돌리기",
      loadingFile: "파일을 불러오는 중…"
    },
    history: {
      current: "현재 서버 저장본",
      versionChoice: "버전 · {name}",
      recoveryChoice: "복구 지점 {position} · {time}",
      comparing: "비교하는 중…",
      compare: "비교",
      panelTitle: "버전 비교",
      panelDescription:
        "두 시점의 파일을 줄 단위로 비교합니다. 목록의 “비교” 버튼은 그 시점과 현재 서버 저장본을 비교합니다.",
      needsHistory: "비교하려면 버전이나 복구 지점이 하나 이상 있어야 합니다.",
      from: "기준",
      to: "비교 대상",
      same: "두 시점의 파일이 같습니다."
    }
  },
  {
    changes: {
      title: "Changes",
      refresh: "Refresh",
      baseFallback: "Compares the server save with the last synced commit.",
      comparing: "Comparing changes…",
      savedOnly:
        "Only content saved to the server from Studio is compared. Save browser-only drafts to the server first.",
      empty: "The server save matches the last synced commit.",
      lastSyncedCommit: "Last synced commit",
      serverSave: "Server save",
      switchConfirm: "Discard changes and switch",
      switchDescription:
        "The server save has {count} uncommitted changes. Switching replaces the server save with the files on {branch}. The current state stays as a recovery point in version history; to keep it, commit to a new branch first.",
      switchTitle: "Switch to {branch}?",
      revertConfirm: "Revert",
      revertDescription:
        "Restores this file in the server save to the last synced commit. The current state stays as a recovery point in version history. Browser drafts open in Studio are not changed.",
      revertTitle: "Revert {path}?"
    },
    branches: {
      title: "Branches",
      description:
        "Switching branches replaces the server save with that branch's files. If there are uncommitted changes, you'll be asked first.",
      loading: "Loading branches…",
      newBranchDescription: "Creates the new branch from the last synced commit on {branch}.",
      newBranchName: "New branch name",
      checkout: "Link this project to the branch after creating it",
      create: "Create branch",
      emptyTitle: "No branches",
      emptyBody: "No branches were found in the remote repository.",
      listLabel: "Remote branches",
      linked: "Linked",
      switch: "Switch"
    },
    pullRequests: {
      description: "Opens a {noun} from the commits pushed to {branch}, using your Git account token.",
      listLabel: "{noun} list",
      closed: "Closed",
      merged: "Merged",
      open: "Open",
      readOnly: "This Git service is registered as read-only, so a {noun} can't be opened.",
      noTargets: "There's no other branch to merge into. Create a branch and push commits first.",
      targetBranch: "Target branch",
      title: "Title",
      body: "Description",
      submit: "Open {noun}"
    },
    results: {
      switchedDiscarded:
        "Switched to {branch}. The previous server save remains as a recovery point in version history.",
      switched: "Switched to {branch}. Reopen Studio to work with this branch's files.",
      checkInput: "Check the input.",
      branchCreatedLinked: "Created {branch} and linked this project to it.",
      branchCreated: "Created {branch}.",
      reverted: "Reverted {path} to the last synced commit. The previous server save remains as a recovery point.",
      pullRequestOpened: "Opened request #{number}."
    },
    diff: {
      added: "Added",
      deleted: "Deleted",
      modified: "Modified",
      binaryUnreadable: "This is a binary file, so it can't be compared line by line.",
      tooLarge: "This file is larger than 256 KiB, so it isn't compared here.",
      noChanges: "No files changed.",
      summary: "{count} files changed · {parts}",
      summaryPart: "{label} {count}",
      baseGit: "Compares the server save with {sha}, the last synced commit on {branch}.",
      baseVersion: "Compares the server save with the last version, “{name}”.",
      baseNone: "There's nothing to compare against yet. Create a version or link a Git repository to see changes.",
      failureNotFound: "Couldn't find the file or record to compare. Refresh the list.",
      failureConflict: "The server save changed in the meantime. Refresh the list and try again.",
      failureRemoteChanged: "The remote repository changed. Pull the changes, then compare again.",
      failureForbidden: "You don't have permission to view these changes.",
      failureTooLarge: "The project is too large to compare.",
      failureGeneric: "Couldn't load the changes. Try again in a moment.",
      preparing: "Preparing the comparison…",
      sideBySide: "Side by side",
      inline: "Inline",
      emptyTitle: "No files changed",
      fileList: "Changed files",
      binary: "Binary",
      selectFile: "Select a file to see its line-by-line differences.",
      fileCompare: "Compare {path}",
      layout: "Comparison layout",
      revertFile: "Revert this file",
      loadingFile: "Loading the file…"
    },
    history: {
      current: "Current server save",
      versionChoice: "Version · {name}",
      recoveryChoice: "Recovery point {position} · {time}",
      comparing: "Comparing…",
      compare: "Compare",
      panelTitle: "Compare versions",
      panelDescription:
        "Compares the files at two points line by line. The “Compare” button in the list compares that point with the current server save.",
      needsHistory: "You need at least one version or recovery point to compare.",
      from: "Base",
      to: "Compare with",
      same: "The files are the same at both points."
    }
  }
);
