import type { ProjectTemplateId } from "@nuriteo/api-client";

export type ProjectTemplateGroup = "framework" | "backend" | "basic" | "example";

export interface ProjectTemplateOption {
  readonly id: ProjectTemplateId;
  readonly name: string;
  readonly description: string;
  readonly group: ProjectTemplateGroup;
  /** A short mark for the template's icon tile. */
  readonly mark: string;
  /**
   * Runs only on the virtual kernel: the shipped runtime has no workflow for Vue, Svelte or a
   * project's own Node server (packages/browser-host/src/onboarding/kernel-templates.ts).
   */
  readonly kernelOnly: boolean;
  /** Extra words the picker's search matches besides the name and description. */
  readonly keywords: readonly string[];
}

export const DEFAULT_PROJECT_TEMPLATE: ProjectTemplateId = "vite-react";

export const PROJECT_TEMPLATE_GROUPS: readonly { readonly id: ProjectTemplateGroup; readonly label: string }[] = [
  { id: "framework", label: "프레임워크" },
  { id: "backend", label: "백엔드" },
  { id: "basic", label: "기본" },
  { id: "example", label: "예제" }
];

export const PROJECT_TEMPLATES: readonly ProjectTemplateOption[] = [
  {
    id: "vite-react",
    name: "Vite + React",
    description: "화면 위주의 웹 앱. 고친 내용이 미리보기에 바로 반영됩니다.",
    group: "framework",
    mark: "R",
    kernelOnly: false,
    keywords: ["react", "리액트", "tsx", "typescript"]
  },
  {
    id: "next-app",
    name: "Next.js",
    description: "여러 페이지와 서버 코드가 있는 웹 앱. App Router를 사용합니다.",
    group: "framework",
    mark: "N",
    kernelOnly: false,
    keywords: ["next", "넥스트", "react", "app router", "ssr"]
  },
  {
    id: "vite-vue",
    name: "Vite + Vue",
    description: "Vue 3 단일 파일 컴포넌트(.vue)로 만드는 웹 앱. HMR로 상태를 유지한 채 반영됩니다.",
    group: "framework",
    mark: "V",
    kernelOnly: true,
    keywords: ["vue", "뷰", "sfc", "typescript"]
  },
  {
    id: "vite-svelte",
    name: "Vite + Svelte",
    description: "Svelte 5 컴포넌트로 만드는 가벼운 웹 앱. 고친 내용이 미리보기에 바로 반영됩니다.",
    group: "framework",
    mark: "S",
    kernelOnly: true,
    keywords: ["svelte", "스벨트", "runes", "typescript"]
  },
  {
    id: "node-express",
    name: "Node.js + Express",
    description: "HTTP API 서버. 서버가 연 포트가 미리보기에 나오고, 저장하면 서버가 다시 시작됩니다.",
    group: "backend",
    mark: "Ex",
    kernelOnly: true,
    keywords: ["node", "노드", "express", "익스프레스", "api", "server", "서버"]
  },
  {
    id: "vite-vanilla",
    name: "Vite + TypeScript",
    description: "프레임워크 없이 TypeScript와 HTML, CSS로 시작합니다.",
    group: "basic",
    mark: "TS",
    kernelOnly: true,
    keywords: ["vanilla", "바닐라", "typescript", "타입스크립트", "html", "css"]
  },
  {
    id: "next-dashboard",
    name: "Next.js Orders Dashboard",
    description: "주문을 검색하고 만들고 상태를 바꾸는 관리자 화면. 서버 컴포넌트와 서버 액션을 씁니다.",
    group: "example",
    mark: "OD",
    kernelOnly: true,
    keywords: ["next", "넥스트", "admin", "관리자", "주문", "대시보드", "예제"]
  },
  {
    id: "react-kanban",
    name: "React Kanban Board",
    description: "카드를 끌어 옮기는 할 일 보드. 되돌리기, 검색, 브라우저 저장이 있습니다.",
    group: "example",
    mark: "KB",
    kernelOnly: true,
    keywords: ["리액트", "칸반", "보드", "todo", "drag", "typescript", "예제"]
  },
  {
    id: "express-chat",
    name: "Express Realtime Chat",
    description: "방을 나눠 대화하는 채팅 서버. 새 메시지가 바로 도착하고 대화가 파일에 남습니다.",
    group: "example",
    mark: "CH",
    kernelOnly: true,
    keywords: ["node", "노드", "익스프레스", "sse", "채팅", "실시간", "예제"]
  }
];

export const PROJECT_TEMPLATE_NAMES: Record<ProjectTemplateId, string> = {
  "express-chat": "Express Realtime Chat",
  "next-app": "Next.js",
  "next-dashboard": "Next.js Orders Dashboard",
  "node-express": "Node.js + Express",
  "react-kanban": "React Kanban Board",
  "vite-react": "Vite + React",
  "vite-svelte": "Vite + Svelte",
  "vite-vanilla": "Vite + TypeScript",
  "vite-vue": "Vite + Vue"
};

/** The templates a new project can start from: kernel-only ones only when the Studio runs on the virtual kernel. */
export function availableProjectTemplates(virtualKernel: boolean): readonly ProjectTemplateOption[] {
  return PROJECT_TEMPLATES.filter((template) => virtualKernel || !template.kernelOnly);
}

export function isKernelOnlyTemplate(id: ProjectTemplateId): boolean {
  return PROJECT_TEMPLATES.some((template) => template.id === id && template.kernelOnly);
}

/**
 * Whether `template` matches every word of `query`, case and spacing ignored. `shownDescription`
 * is the description in the viewer's language, so its words match too.
 */
export function matchesTemplateQuery(template: ProjectTemplateOption, query: string, shownDescription = ""): boolean {
  const haystack = [template.name, template.description, shownDescription, ...template.keywords]
    .join(" ")
    .toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/u)
    .filter(Boolean)
    .every((word) => haystack.includes(word));
}
