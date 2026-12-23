import { defineMessages } from "#src/i18n/define-messages.ts";

export const mfaPolicy = defineMessages(
  {
    schema: {
      policyInvalid: "변경을 안전하게 반영하지 못했습니다. 기존 정책은 그대로 유지됩니다.",
      queryInvalid: "이메일 또는 표시 이름으로 찾기"
    },
    hook: {
      unchanged: "변경하지 못했습니다. 기존 정책은 그대로 유지됩니다.",
      applied: "2단계 인증 정책을 적용하고 등록 기한을 조정했습니다.",
      resetDone:
        "{name}님의 2단계 인증과 세션을 초기화했습니다. 비밀번호로 로그인한 뒤 2단계 인증을 다시 등록하도록 알려 주세요.",
      queryShort: "두 글자 이상 입력하세요.",
      conflict:
        "그사이 정책이나 사용자가 바뀌었거나, 2단계 인증을 등록한 활성 로컬 관리자가 없습니다. 정책은 바뀌지 않았습니다. 새로 고친 뒤 영향을 다시 검토하세요.",
      reauthPolicy: "보안을 위해 다시 로그인한 뒤 정책 변경을 다시 시도하세요.",
      forbiddenPolicy: "정책을 변경할 관리자 권한이 없습니다.",
      reauth: "보안을 위해 다시 로그인한 뒤 다시 시도하세요.",
      forbiddenReset:
        "이 사용자를 초기화할 수 없습니다. 관리자 권한이 있는지, 2단계 인증을 등록한 마지막 관리자가 아닌지 확인하세요.",
      changedUser: "그사이 사용자의 인증 정보가 바뀌었습니다. 다시 검색한 뒤 시도하세요.",
      failed: "처리하지 못했습니다. 잠시 후 다시 시도하세요."
    },
    title: "2단계 인증 정책",
    description:
      "비밀번호로 로그인하는 사용자 중 누가 인증 앱(MFA)을 반드시 등록해야 하는지 정합니다. 로그인 제공자만 쓰는 계정에는 적용되지 않습니다.",
    required: "2단계 인증이 필수인 사용자",
    grace: "등록 유예 기간(일)",
    graceDescription: "이 기간 안에 등록하지 않으면 등록할 때까지 사용이 제한됩니다.",
    reload: "최신 상태 불러오기",
    previewNote: "적용하기 전에 영향받는 사용자를 먼저 보여 줍니다. 아직 아무것도 바뀌지 않습니다.",
    reviewing: "검토 중…",
    review: "영향 검토",
    current: "현재 정책",
    impactTitle: "적용하면 이렇게 바뀝니다",
    offImpact:
      "아무에게도 등록을 요구하지 않습니다. 사용이 제한된 사용자는 바로 다시 사용할 수 있고, 이미 등록한 2단계 인증은 그대로 유지됩니다.",
    affected: "필수 대상",
    unenrolled: "아직 등록하지 않은 사용자",
    restricted: "즉시 사용이 제한되는 사용자",
    enrolledAdmins: "등록을 마친 로컬 관리자",
    people: "{count}명",
    enrollSelf: "내 2단계 인증 등록",
    blocked:
      "아직 적용할 수 없습니다. 모두 잠기는 일을 막기 위해 활성 로컬 관리자 중 한 명 이상이 먼저 2단계 인증을 등록해야 합니다.",
    immediate: "유예 기간이 0일이라 {count}명은 적용 즉시 2단계 인증을 등록해야 계속 사용할 수 있습니다.",
    applying: "적용 중…",
    apply: "정책 적용",
    resetTitle: "접근 복구",
    resetDescription: "인증 앱과 복구 코드를 모두 잃은 사용자의 2단계 인증을 초기화합니다.",
    search: "이메일 또는 표시 이름으로 찾기",
    searchButton: "사용자 검색",
    verifyIdentity: "초기화하기 전에 전화나 대면으로 본인이 맞는지 확인하세요.",
    confirmTitle: "2단계 인증을 초기화할까요?",
    confirmDescription:
      "{name} ({email}) 사용자의 인증 앱 등록, 복구 코드와 모든 활성 세션이 폐기됩니다. 모든 기기에서 로그아웃되며 되돌릴 수 없습니다.",
    resetting: "초기화 중…",
    resetConfirm: "2단계 인증 초기화",
    noTargets: "초기화할 수 있는 사용자가 없습니다",
    noTargetsBody: "2단계 인증을 등록한 활성 사용자만 검색됩니다. 내 계정은 여기에서 초기화할 수 없습니다.",
    results: "검색 결과",
    resetLabel: "{name} 2단계 인증 초기화",
    reset: "초기화",
    modes: {
      off: {
        label: "사용자 선택",
        description: "각 사용자가 직접 켜고 끕니다."
      },
      administrators: {
        label: "관리자만 필수",
        description: "비밀번호로 로그인하는 관리자는 반드시 등록해야 합니다."
      },
      all_local_users: {
        label: "모든 로컬 사용자 필수",
        description: "비밀번호로 로그인하는 모든 사용자가 반드시 등록해야 합니다."
      }
    }
  },
  {
    schema: {
      policyInvalid: "The change could not be applied safely. The existing policy is unchanged.",
      queryInvalid: "Search by email or display name"
    },
    hook: {
      unchanged: "Could not change it. The existing policy is unchanged.",
      applied: "Applied the two-step verification policy and adjusted setup deadlines.",
      resetDone:
        "Reset two-step verification and sessions for {name}. Ask them to sign in with their password and set up two-step verification again.",
      queryShort: "Enter at least two characters.",
      conflict:
        "The policy or users changed in the meantime, or no active local administrator has two-step verification. The policy was not changed. Refresh and review the impact again.",
      reauthPolicy: "For security, sign in again and retry the policy change.",
      forbiddenPolicy: "You do not have administrator rights to change the policy.",
      reauth: "For security, sign in again and try again.",
      forbiddenReset:
        "This user cannot be reset. Check that you have administrator rights and that they are not the last administrator with two-step verification.",
      changedUser: "The user's credentials changed in the meantime. Search again and retry.",
      failed: "Could not complete it. Try again in a moment."
    },
    title: "Two-step verification policy",
    description:
      "Decides which password users must set up an authenticator app (MFA). Accounts that only use a sign-in provider are not affected.",
    required: "Who must use two-step verification",
    grace: "Setup grace period (days)",
    graceDescription: "If they do not set it up within this period, access is limited until they do.",
    reload: "Load latest",
    previewNote: "Shows who is affected before applying. Nothing changes yet.",
    reviewing: "Reviewing…",
    review: "Review impact",
    current: "Current policy",
    impactTitle: "Applying this changes the following",
    offImpact:
      "No one is required to set it up. Restricted users regain access right away, and existing two-step verification stays in place.",
    affected: "Required for",
    unenrolled: "Not set up yet",
    restricted: "Restricted immediately",
    enrolledAdmins: "Local administrators set up",
    people: "{count}",
    enrollSelf: "Set up my two-step verification",
    blocked:
      "This cannot be applied yet. To avoid locking everyone out, at least one active local administrator must set up two-step verification first.",
    immediate:
      "With a 0-day grace period, {count} people must set up two-step verification as soon as this applies to keep using the service.",
    applying: "Applying…",
    apply: "Apply policy",
    resetTitle: "Access recovery",
    resetDescription:
      "Resets two-step verification for a user who lost both their authenticator app and recovery codes.",
    search: "Search by email or display name",
    searchButton: "Search users",
    verifyIdentity: "Before resetting, confirm their identity by phone or in person.",
    confirmTitle: "Reset two-step verification?",
    confirmDescription:
      "{name} ({email}) loses their authenticator app, recovery codes and all active sessions. They are signed out everywhere, and this cannot be undone.",
    resetting: "Resetting…",
    resetConfirm: "Reset two-step verification",
    noTargets: "No users can be reset",
    noTargetsBody: "Only active users with two-step verification are found. Your own account cannot be reset here.",
    results: "Search results",
    resetLabel: "Reset two-step verification for {name}",
    reset: "Reset",
    modes: {
      off: {
        label: "Each user decides",
        description: "Each user turns it on or off."
      },
      administrators: {
        label: "Required for administrators",
        description: "Administrators who sign in with a password must set it up."
      },
      all_local_users: {
        label: "Required for all local users",
        description: "Everyone who signs in with a password must set it up."
      }
    }
  }
);
