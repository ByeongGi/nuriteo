import { defineMessages } from "#src/i18n/define-messages.ts";

export const maintenance = defineMessages(
  {
    phases: {
      active: {
        badge: "정상 운영",
        description: "모든 사용자가 프로젝트를 보고 저장할 수 있습니다.",
        title: "점검 모드가 꺼져 있습니다"
      },
      draining: {
        badge: "전환 중",
        description: "새 저장은 이미 막았고, 먼저 시작된 저장이 끝나기를 기다립니다. 이 화면을 닫아도 계속 진행됩니다.",
        title: "점검 모드로 바꾸고 있습니다"
      },
      maintenance: {
        badge: "점검 중",
        description:
          "사용자는 프로젝트를 볼 수 있지만 저장하거나 수정할 수 없습니다. 작업이 끝나면 점검 모드를 끄세요.",
        title: "점검 모드가 켜져 있습니다"
      }
    },
    title: "점검 모드",
    description: "업데이트나 복구를 하는 동안 저장과 수정을 잠시 막습니다. 보기는 계속할 수 있습니다.",
    writes: "새 저장과 수정",
    open: "가능",
    blocked: "차단됨",
    activeWrites: "처리 중인 저장",
    writeCount: "{count}개",
    checkStatus: "현재 상태 확인",
    whenOn: "점검 모드를 켜면",
    during: "점검 중에는",
    footer:
      "최근 관리자 재인증이 필요합니다. 종료 제한 시간을 넘기면 안전을 위해 차단 상태를 유지합니다. 이때는 현재 상태를 확인한 뒤 다시 시도하세요.",
    viewProjects: "프로젝트 보기",
    viewProjectsDescription: "평소처럼 열어 볼 수 있습니다.",
    saveEdit: "저장과 수정",
    saveEditDescription: "새 저장과 변경 요청은 거부되고, 사용자 화면에 점검 중이라는 안내가 나타납니다.",
    block: "차단",
    inflight: "이미 시작된 저장",
    inflightDescription: "중간에 끊지 않고 끝날 때까지 기다린 뒤 점검 모드로 바뀝니다.",
    afterFinish: "완료 후 전환",
    confirmOff: "점검 모드를 끌까요?",
    confirmOn: "점검 모드를 켤까요?",
    confirmOffDescription:
      "모든 사용자가 바로 다시 저장할 수 있습니다. 업데이트나 복구 작업이 끝났는지 먼저 확인하세요.",
    confirmOnDescription:
      "지금부터 모든 사용자의 새 저장과 수정이 거부됩니다. 이미 시작된 저장이 끝난 뒤 전환되며, 점검 모드는 언제든 끌 수 있습니다.",
    turnOff: "점검 모드 끄기",
    turnOn: "점검 모드 켜기",
    turningOff: "끄는 중…",
    waiting: "진행 중인 저장을 기다리는 중…",
    hook: {
      enabled: "점검 모드를 켰습니다. 작업을 마치면 이 화면에서 다시 끄세요.",
      disabled: "점검 모드를 껐습니다. 이제 모든 사용자가 다시 저장할 수 있습니다.",
      reauth: "보안을 위해 다시 로그인한 뒤 점검 모드를 변경하세요.",
      forbidden: "점검 모드를 변경할 권한이 없습니다.",
      timeout:
        "진행 중인 저장이 제한 시간 안에 끝나지 않았습니다. 안전을 위해 새 저장은 계속 막혀 있습니다. 현재 상태를 확인하세요.",
      unknown: "변경됐는지 확인할 수 없습니다. 현재 상태를 확인한 뒤 다시 시도하세요.",
      failed: "점검 모드를 변경하지 못했습니다. 현재 상태를 확인한 뒤 다시 시도하세요."
    }
  },
  {
    phases: {
      active: {
        badge: "Normal operation",
        description: "Everyone can view and save projects.",
        title: "Maintenance mode is off"
      },
      draining: {
        badge: "Switching",
        description:
          "New saves are already blocked, and saves already under way are finishing. This continues even if you close this page.",
        title: "Switching to maintenance mode"
      },
      maintenance: {
        badge: "Under maintenance",
        description:
          "People can view projects but cannot save or edit them. Turn maintenance mode off when you are done.",
        title: "Maintenance mode is on"
      }
    },
    title: "Maintenance mode",
    description: "Pauses saving and editing during an update or restore. Viewing still works.",
    writes: "New saves and edits",
    open: "Allowed",
    blocked: "Blocked",
    activeWrites: "Saves in progress",
    writeCount: "{count}",
    checkStatus: "Check current status",
    whenOn: "When maintenance mode is on",
    during: "During maintenance",
    footer:
      "Requires a recent administrator re-authentication. If the drain time limit passes, saving stays blocked for safety; check the current status, then try again.",
    viewProjects: "Viewing projects",
    viewProjectsDescription: "Projects open as usual.",
    saveEdit: "Saving and editing",
    saveEditDescription: "New saves and changes are refused, and people see a maintenance notice.",
    block: "Blocked",
    inflight: "Saves already under way",
    inflightDescription: "They are not interrupted; maintenance mode starts once they finish.",
    afterFinish: "Switches after they finish",
    confirmOff: "Turn off maintenance mode?",
    confirmOn: "Turn on maintenance mode?",
    confirmOffDescription: "Everyone can save again right away. Check that the update or restore has finished first.",
    confirmOnDescription:
      "From now on, new saves and edits are refused for everyone. The switch happens after saves under way finish, and you can turn maintenance mode off at any time.",
    turnOff: "Turn off maintenance mode",
    turnOn: "Turn on maintenance mode",
    turningOff: "Turning off…",
    waiting: "Waiting for saves in progress…",
    hook: {
      enabled: "Maintenance mode is on. Turn it off here when you finish.",
      disabled: "Maintenance mode is off. Everyone can save again.",
      reauth: "For security, sign in again before changing maintenance mode.",
      forbidden: "You do not have permission to change maintenance mode.",
      timeout: "Saves in progress did not finish in time. New saves stay blocked for safety. Check the current status.",
      unknown: "Could not confirm the change. Check the current status, then try again.",
      failed: "Could not change maintenance mode. Check the current status, then try again."
    }
  }
);
