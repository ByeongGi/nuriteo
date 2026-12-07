import Link from "next/link";

import { homeEntryStyles } from "#src/app/_components/home-entry.styles.ts";
import { buttonVariants } from "#src/components/ui/button.styles.ts";

const features = [
  {
    description: "Node.js나 편집기를 설치하지 않아도 됩니다. 프로젝트를 열면 코드와 실행 결과를 한 화면에서 봅니다.",
    title: "브라우저만 있으면 됩니다"
  },
  {
    description: "코드와 계정은 조직이 직접 운영하는 서버에 저장됩니다. 외부 서비스에 가입할 필요가 없습니다.",
    title: "우리 서버에 보관합니다"
  },
  {
    description: "워크스페이스에 동료를 초대하고 프로젝트마다 볼 수 있는 사람과 고칠 수 있는 사람을 정합니다.",
    title: "팀과 함께 씁니다"
  }
] as const;

export function HomeEntry() {
  const styles = homeEntryStyles();

  return (
    <main className={styles.page()} id="main-content" tabIndex={-1}>
      <div className={styles.inner()}>
        <section className={styles.hero()} aria-labelledby="home-title">
          <div className={styles.copy()}>
            <h1 className={styles.title()} id="home-title">코드를 열고, 바로 실행하세요.</h1>
            <p className={styles.lead()}>설치 없이 브라우저에서 Node.js 프로젝트를 개발하고 실행하는 우리 조직의 작업 공간입니다.</p>
            <div className={styles.actions()}>
              <Link className={buttonVariants({ className: styles.action(), size: "lg", variant: "primary" })} href="/sign-in">로그인하고 시작하기</Link>
              <Link className={buttonVariants({ className: styles.action(), size: "lg" })} href="/examples">공개 예제 둘러보기</Link>
            </div>
          </div>
          <ProductPreview />
        </section>

        <ul className={styles.features()} aria-label="NURITEO의 특징">
          {features.map((feature) => (
            <li className={styles.feature()} key={feature.title}>
              <h2 className={styles.featureTitle()}>{feature.title}</h2>
              <p className={styles.featureDescription()}>{feature.description}</p>
            </li>
          ))}
        </ul>
      </div>
    </main>
  );
}

function ProductPreview() {
  const styles = homeEntryStyles();

  return (
    <figure className={styles.product()}>
      <figcaption className="sr-only">Studio에서 코드를 고치고 실행 결과를 확인하는 화면 예시</figcaption>
      <div aria-hidden="true">
        <div className={styles.productBar()}><span className={styles.productName()}>고객 포털</span><span>저장됨</span></div>
        <div className={styles.productBody()}>
          <div className={styles.explorer()}>
            <span className={styles.file({ className: styles.activeFile() })}>App.tsx</span>
            <span className={styles.file()}>main.tsx</span>
            <span className={styles.file()}>styles.css</span>
            <span className={styles.file()}>package.json</span>
          </div>
          <div className={styles.code()}>
            <span className={styles.lineNumbers()}>1<br />2<br />3<br />4<br />5<br />6<br />7</span>
            <code className={styles.codeText()}><span className={styles.codeKeyword()}>import</span> {"{ useState }"} <span className={styles.codeKeyword()}>from</span> <span className={styles.codeString()}>&quot;react&quot;</span>;<br /><br /><span className={styles.codeKeyword()}>export default function</span> App() {"{"}<br />{"  "}<span className={styles.codeKeyword()}>const</span> [count] = useState(3);<br />{"  "}<span className={styles.codeKeyword()}>return</span> &lt;b&gt;방문 {"{count}"}회&lt;/b&gt;;<br />{"}"}<br /></code>
          </div>
        </div>
        <div className={styles.preview()}><span className={styles.previewStatus()}>실행 중</span><span className={styles.previewResult()}>방문 3회</span></div>
      </div>
    </figure>
  );
}
