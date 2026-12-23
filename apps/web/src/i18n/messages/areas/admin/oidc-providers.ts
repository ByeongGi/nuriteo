import { defineMessages } from "#src/i18n/define-messages.ts";

export const oidcProviders = defineMessages(
  {
    invalid:
      "연결 정보가 맞지 않거나 서버에 연결할 수 없습니다. 발급자 주소, 클라이언트 ID와 비밀키, 등록한 리디렉션 주소를 확인하세요.",
    hook: {
      invalid:
        "연결 정보가 맞지 않거나 서버에 연결할 수 없습니다. 발급자 주소, 클라이언트 ID와 비밀키, 등록한 리디렉션 주소를 확인하세요.",
      saved: "연결 정보를 저장했습니다.",
      rotated: "비밀키를 교체했습니다. 이제 위에서 연결을 확인하고 활성화하세요.",
      activated: "연결을 확인했습니다. 이제 로그인 화면에 표시됩니다.",
      disabled: "비활성화했습니다. 로그인 화면에서 사라졌습니다.",
      duplicate:
        "이름이나 발급자 주소가 같은 로그인 제공자가 이미 있습니다. 다른 이름을 쓰거나 목록에서 기존 항목을 확인하세요.",
      unknown: "변경이 완료되었을 수 있습니다. 페이지를 새로고침한 뒤 다시 시도하세요.",
      conflict: "다른 곳에서 제공자가 변경되었습니다. 페이지를 새로고침한 뒤 다시 시도하세요.",
      reauth: "보안을 위해 다시 로그인한 뒤 제공자 변경을 다시 시도하세요.",
      forbidden: "이 제공자를 변경할 관리자 권한이 없습니다.",
      disableFirst: "먼저 제공자를 비활성화하고 연결된 계정을 제거한 뒤 삭제하세요.",
      failed: "변경하지 못했습니다. 잠시 후 다시 시도하세요."
    },
    console: {
      add: "로그인 제공자 추가",
      title: "로그인 제공자",
      description: "회사 계정(SSO)으로 로그인할 수 있게 OIDC 서비스를 연결합니다.",
      emptyTitle: "아직 연결한 로그인 제공자가 없습니다",
      emptyBody:
        "지금은 이메일과 비밀번호로만 로그인합니다. Google Workspace, Okta, Keycloak처럼 OIDC를 지원하는 서비스를 연결할 수 있습니다.",
      list: "로그인 제공자 목록",
      meta: "{issuer} · 연결된 계정 {count}개",
      newDescription: "저장해도 로그인 화면에 바로 나타나지 않습니다. 다음 화면에서 연결을 확인한 뒤 활성화합니다.",
      name: "이름",
      nameDescription: "로그인 버튼에 표시됩니다. 예: 회사 계정",
      issuerLabel: "발급자 주소 (Issuer URL)",
      issuerDescription: "로그인 서비스의 OIDC 설정에서 확인할 수 있는 HTTPS 주소입니다.",
      clientId: "클라이언트 ID",
      clientIdDescription: "로그인 서비스에 웹 애플리케이션을 등록하면 발급됩니다.",
      clientSecret: "클라이언트 비밀키",
      secretDescription: "저장한 뒤에는 다시 볼 수 없습니다.",
      saving: "저장 중…",
      saveContinue: "저장하고 계속",
      connection: "연결 정보",
      issuer: "발급자 주소",
      redirect: "리디렉션 주소",
      changeIssuer: "발급자 주소를 바꾸려면 로그인 제공자를 새로 추가하세요.",
      saveConnection: "연결 정보 저장",
      rotateTitle: "비밀키 교체",
      rotateDescription: "로그인 서비스에서 비밀키를 새로 발급했을 때만 입력하세요.",
      newSecret: "새 클라이언트 비밀키",
      rotate: "비밀키 교체",
      id: "제공자 ID",
      updated: "마지막 변경",
      configVersion: "설정 버전",
      secretVersion: "비밀키 버전",
      deleteTitle: "로그인 제공자 삭제",
      deleteDescription: "연결 정보와 저장된 비밀키가 삭제되며 되돌릴 수 없습니다.",
      disableConfirmTitle: "{name} 로그인을 중단할까요?",
      disableConfirmDescription:
        "로그인 화면에서 바로 사라집니다. 이 방법으로만 로그인하는 사용자는 다시 활성화할 때까지 로그인할 수 없습니다. 연결된 계정 {count}개의 정보는 유지됩니다.",
      disabling: "비활성화 중…",
      disable: "비활성화",
      deleteConfirmTitle: "{name}을(를) 삭제할까요?",
      deleteConfirmDescription:
        "연결 정보와 저장된 비밀키가 영구적으로 삭제됩니다. 다시 쓰려면 처음부터 등록해야 합니다.",
      deleting: "삭제 중…",
      activeTitle: "로그인 화면에 표시되고 있습니다",
      activeDescription:
        "이 제공자에 연결된 계정은 {count}개입니다. 연결 정보나 비밀키를 바꾸려면 먼저 비활성화하세요.",
      checkTitle: "연결을 확인하면 사용할 수 있습니다",
      checkDescription:
        "아래 주소를 로그인 서비스에 등록한 다음 연결을 확인하세요. 확인에 실패하면 로그인 화면은 바뀌지 않습니다.",
      activate: "연결 확인 후 활성화",
      redirectLabel: "리디렉션 주소 (Redirect URI)",
      disableFirst: "먼저 비활성화해야 삭제할 수 있습니다.",
      linked: "연결된 계정이 {count}개 있어 삭제할 수 없습니다. 각 사용자가 계정 설정에서 연결을 해제해야 합니다.",
      delete: "삭제"
    }
  },
  {
    invalid:
      "The connection details are wrong or the server cannot be reached. Check the issuer URL, client ID and secret, and the registered redirect URI.",
    hook: {
      invalid:
        "The connection details are wrong or the server cannot be reached. Check the issuer URL, client ID and secret, and the registered redirect URI.",
      saved: "Saved the connection details.",
      rotated: "Replaced the secret. Now check the connection above and activate it.",
      activated: "Connection checked. It now appears on the sign-in page.",
      disabled: "Deactivated. It no longer appears on the sign-in page.",
      duplicate:
        "A sign-in provider with the same name or issuer already exists. Use another name or check the existing entry.",
      unknown: "The change may have completed. Refresh the page and try again.",
      conflict: "The provider was changed elsewhere. Refresh the page and try again.",
      reauth: "For security, sign in again and retry the provider change.",
      forbidden: "You do not have administrator rights to change this provider.",
      disableFirst: "Deactivate the provider and remove linked accounts before deleting it.",
      failed: "Could not make the change. Try again in a moment."
    },
    console: {
      add: "Add a sign-in provider",
      title: "Sign-in providers",
      description: "Connect an OIDC service so people can sign in with their organization account (SSO).",
      emptyTitle: "No sign-in providers connected yet",
      emptyBody:
        "Right now people sign in only with email and password. You can connect any OIDC service, such as Google Workspace, Okta or Keycloak.",
      list: "Sign-in provider list",
      meta: "{issuer} · {count} linked accounts",
      newDescription:
        "Saving does not show it on the sign-in page yet. Check the connection on the next page, then activate it.",
      name: "Name",
      nameDescription: "Shown on the sign-in button, for example Company account",
      issuerLabel: "Issuer URL",
      issuerDescription: "The HTTPS address shown in the sign-in service's OIDC settings.",
      clientId: "Client ID",
      clientIdDescription: "Issued when you register a web application with the sign-in service.",
      clientSecret: "Client secret",
      secretDescription: "It cannot be viewed again after saving.",
      saving: "Saving…",
      saveContinue: "Save and continue",
      connection: "Connection details",
      issuer: "Issuer URL",
      redirect: "Redirect URI",
      changeIssuer: "To change the issuer URL, add a new sign-in provider.",
      saveConnection: "Save connection details",
      rotateTitle: "Replace secret",
      rotateDescription: "Enter one only after issuing a new secret in the sign-in service.",
      newSecret: "New client secret",
      rotate: "Replace secret",
      id: "Provider ID",
      updated: "Last changed",
      configVersion: "Configuration version",
      secretVersion: "Secret version",
      deleteTitle: "Delete sign-in provider",
      deleteDescription: "Deletes the connection details and stored secret. This cannot be undone.",
      disableConfirmTitle: "Stop sign-in with {name}?",
      disableConfirmDescription:
        "It disappears from the sign-in page right away. People who sign in only this way cannot sign in until it is reactivated. The {count} linked accounts are kept.",
      disabling: "Deactivating…",
      disable: "Deactivate",
      deleteConfirmTitle: "Delete {name}?",
      deleteConfirmDescription:
        "The connection details and stored secret are deleted permanently. To use it again, register it from scratch.",
      deleting: "Deleting…",
      activeTitle: "Shown on the sign-in page",
      activeDescription:
        "{count} accounts are linked to this provider. Deactivate it first to change the connection details or secret.",
      checkTitle: "Check the connection to start using it",
      checkDescription:
        "Register the address below with the sign-in service, then check the connection. If the check fails, the sign-in page does not change.",
      activate: "Check connection and activate",
      redirectLabel: "Redirect URI",
      disableFirst: "Deactivate it first to delete it.",
      linked:
        "It cannot be deleted while {count} accounts are linked. Each person must unlink it in their account settings.",
      delete: "Delete"
    }
  }
);
