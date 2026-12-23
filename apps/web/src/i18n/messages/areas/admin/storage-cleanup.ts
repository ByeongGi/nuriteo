import { defineMessages } from "#src/i18n/define-messages.ts";

export const storageCleanup = defineMessages(
  {
    amount: "{count}개",
    amountAtLeast: "{count}개 이상",
    back: "운영 현황",
    title: "저장 공간 정리",
    description: "더 이상 쓰지 않는 파일이 얼마나 쌓였는지 확인합니다. 이 화면에서는 아무것도 삭제하지 않습니다.",
    checking: "확인하는 중…",
    recheck: "다시 확인",
    settings: "정리 설정",
    gcOn: "자동 정리 켜짐",
    gcOff: "자동 정리 꺼짐",
    nothing: "정리할 파일이 없습니다",
    candidates: "정리할 수 있는 파일이 {amount} 있습니다",
    files: "정리할 파일",
    space: "비울 수 있는 공간",
    spaceAtLeast: "{size} 이상",
    grace: "삭제 전 보관 기간",
    none: "없음",
    limitNote: "한 번에 {count}개까지만 확인하므로 실제로는 더 많을 수 있습니다.",
    failed: "다시 확인하지 못했습니다. 위 숫자는 이전에 확인한 결과입니다.",
    gcDisabledNote: "쓰지 않는 파일이 저절로 지워지지 않습니다. 공간을 비우려면 정리 설정에서 자동 정리를 켜세요.",
    idleNote: "쓰지 않는 파일은 보관 기간이 지나면 자동으로 지워집니다. 할 일이 없습니다.",
    pendingNote: "다음 자동 정리 때 지워집니다. 따로 할 일이 없습니다."
  },
  {
    amount: "{count} files",
    amountAtLeast: "At least {count} files",
    back: "Operations",
    title: "Storage cleanup",
    description: "Shows how many unused files have built up. Nothing is deleted from this page.",
    checking: "Checking…",
    recheck: "Check again",
    settings: "Cleanup settings",
    gcOn: "Automatic cleanup on",
    gcOff: "Automatic cleanup off",
    nothing: "Nothing to clean up",
    candidates: "{amount} can be cleaned up",
    files: "Files to clean up",
    space: "Space that can be freed",
    spaceAtLeast: "At least {size}",
    grace: "Retention before deletion",
    none: "None",
    limitNote: "Only {count} files are checked at a time, so there may be more.",
    failed: "Could not check again. The numbers above are from the previous check.",
    gcDisabledNote:
      "Unused files are not deleted on their own. To free space, turn on automatic cleanup in the cleanup settings.",
    idleNote: "Unused files are deleted automatically once their retention passes. Nothing to do.",
    pendingNote: "They will be deleted at the next automatic cleanup. Nothing else to do."
  }
);
