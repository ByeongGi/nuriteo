import { defineMessages } from "#src/i18n/define-messages.ts";

export const integrations = defineMessages(
  {
    detail: {
      active: "사용 중",
      inactive: "비활성",
      technical: "기술 정보",
      neverChecked: "확인 기록 없음"
    },
    ca: {
      rejected: "CA 번들 또는 실제 연동 사전 점검이 거부되었습니다.",
      hook: {
        connectFailed: "이 인증서로 서버에 연결하지 못했습니다. PEM 형식, 유효 기간과 서버 주소를 확인하세요.",
        staged: "인증서를 저장했습니다. 이제 연결을 확인하고 적용하세요.",
        activated: "연결을 확인하고 인증서를 적용했습니다.",
        reauth: "보안을 위해 다시 로그인한 뒤 인증서 변경을 다시 시도하세요.",
        forbidden: "인증서를 변경할 관리자 권한이 없습니다.",
        refresh: "페이지를 새로고침한 뒤 다시 시도하세요.",
        conflict: "다른 곳에서 인증서가 변경되었습니다. 페이지를 새로고침한 뒤 다시 시도하세요.",
        saveFirst: "먼저 연결 정보를 저장한 뒤 인증서를 등록하세요.",
        failed: "인증서를 처리하지 못했습니다. 잠시 후 다시 시도하세요."
      },
      private: "사설 인증서",
      optional: "사설 인증서 (선택)",
      whenNeeded: "서버가 회사 내부 인증 기관(CA)의 인증서를 쓸 때만 등록하세요. 공인 인증서를 쓰면 필요하지 않습니다.",
      loading: "인증서를 불러오는 중…",
      reload: "다시 불러오기",
      registered: "등록한 인증서",
      pem: "CA 인증서 (PEM)",
      newPem: "새 CA 인증서 (PEM)",
      pemDescription:
        "-----BEGIN CERTIFICATE-----로 시작하는 텍스트를 붙여 넣으세요. 최대 1MiB, 인증서 64개까지 등록할 수 있습니다.",
      notYet: "저장해도 바로 적용되지 않습니다. 실제 연결을 확인한 뒤 활성화해야 적용됩니다.",
      save: "인증서 저장",
      validUntil: "{date}까지 유효",
      applied: "적용 중",
      needsCheck: "확인 필요",
      activate: "연결 확인 후 적용"
    },
    smtp: {
      title: "SMTP 인증서",
      description:
        "회사 메일 서버가 내부 인증 기관(CA)의 인증서를 쓸 때만 필요합니다. 공인 인증서를 쓰면 등록하지 않아도 됩니다.",
      setupFirst: "먼저 메일 서버를 설정하세요",
      openSettings: "인스턴스 설정 열기",
      setupBody: "SMTP 서버 주소와 보안 방식을 저장하면 이 화면에서 인증서를 등록할 수 있습니다.",
      private: "사설 인증서",
      customTrusted:
        "메일을 보낼 때 등록한 인증서로 서버를 확인합니다. 새 인증서를 저장해도 적용하기 전까지는 기존 인증서를 계속 씁니다.",
      publicOnly: "지금은 공인 인증서만 신뢰합니다."
    }
  },
  {
    detail: {
      active: "Active",
      inactive: "Inactive",
      technical: "Technical details",
      neverChecked: "Never checked"
    },
    ca: {
      rejected: "The CA bundle or the live integration preflight was rejected.",
      hook: {
        connectFailed:
          "Could not connect to the server with this certificate. Check the PEM format, validity period and server address.",
        staged: "Saved the certificate. Now check the connection and apply it.",
        activated: "Checked the connection and applied the certificate.",
        reauth: "For security, sign in again and retry the certificate change.",
        forbidden: "You do not have administrator rights to change certificates.",
        refresh: "Refresh the page and try again.",
        conflict: "The certificate was changed elsewhere. Refresh the page and try again.",
        saveFirst: "Save the connection details before registering a certificate.",
        failed: "Could not process the certificate. Try again in a moment."
      },
      private: "Private certificate",
      optional: "Private certificate (optional)",
      whenNeeded:
        "Register one only if the server uses a certificate from your organization's internal certificate authority (CA). Not needed for public certificates.",
      loading: "Loading certificates…",
      reload: "Reload",
      registered: "Registered certificates",
      pem: "CA certificate (PEM)",
      newPem: "New CA certificate (PEM)",
      pemDescription: "Paste the text that starts with -----BEGIN CERTIFICATE-----. Up to 1 MiB and 64 certificates.",
      notYet: "Saving does not apply it yet. It applies once the live connection is checked and it is activated.",
      save: "Save certificate",
      validUntil: "Valid until {date}",
      applied: "Applied",
      needsCheck: "Needs checking",
      activate: "Check connection and apply"
    },
    smtp: {
      title: "SMTP certificates",
      description:
        "Needed only if your mail server uses a certificate from an internal certificate authority (CA). Not needed for public certificates.",
      setupFirst: "Set up the mail server first",
      openSettings: "Open instance settings",
      setupBody: "Once the SMTP server address and security are saved, you can register certificates here.",
      private: "Private certificate",
      customTrusted:
        "Sending mail checks the server against the registered certificate. A newly saved certificate is not used until it is applied.",
      publicOnly: "Only public certificates are trusted right now."
    }
  }
);
