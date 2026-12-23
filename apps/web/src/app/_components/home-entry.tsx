import Link from "next/link";

import { homeEntryStyles } from "#src/app/_components/home-entry.styles.ts";
import { buttonVariants } from "#src/components/ui/button.styles.ts";
import { getMessages } from "#src/i18n/server.ts";
import type { Messages } from "#src/i18n/messages/index.ts";

export async function HomeEntry() {
  const styles = homeEntryStyles();
  const t = await getMessages();
  const features = [
    { description: t.home.featureBrowserDescription, title: t.home.featureBrowserTitle },
    { description: t.home.featureSelfHostedDescription, title: t.home.featureSelfHostedTitle },
    { description: t.home.featureTeamDescription, title: t.home.featureTeamTitle }
  ];

  return (
    <main className={styles.page()} id="main-content" tabIndex={-1}>
      <div className={styles.inner()}>
        <section className={styles.hero()} aria-labelledby="home-title">
          <div className={styles.copy()}>
            <h1 className={styles.title()} id="home-title">
              {t.home.title}
            </h1>
            <p className={styles.lead()}>{t.home.lead}</p>
            <div className={styles.actions()}>
              <Link
                className={buttonVariants({ className: styles.action(), size: "lg", variant: "primary" })}
                href="/sign-in"
              >
                {t.home.signIn}
              </Link>
              <Link className={buttonVariants({ className: styles.action(), size: "lg" })} href="/examples">
                {t.home.browseExamples}
              </Link>
            </div>
          </div>
          <ProductPreview t={t} />
        </section>

        <ul className={styles.features()} aria-label={t.home.featuresLabel}>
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

function ProductPreview({ t }: Readonly<{ t: Messages }>) {
  const styles = homeEntryStyles();

  return (
    <figure className={styles.product()}>
      <figcaption className="sr-only">{t.home.previewCaption}</figcaption>
      <div aria-hidden="true">
        <div className={styles.productBar()}>
          <span className={styles.productName()}>{t.home.previewProject}</span>
          <span>{t.home.previewSaved}</span>
        </div>
        <div className={styles.productBody()}>
          <div className={styles.explorer()}>
            <span className={styles.file({ className: styles.activeFile() })}>App.tsx</span>
            <span className={styles.file()}>main.tsx</span>
            <span className={styles.file()}>styles.css</span>
            <span className={styles.file()}>package.json</span>
          </div>
          <div className={styles.code()}>
            <span className={styles.lineNumbers()}>
              1<br />2<br />3<br />4<br />5<br />6<br />7
            </span>
            <code className={styles.codeText()}>
              <span className={styles.codeKeyword()}>import</span> {"{ useState }"}{" "}
              <span className={styles.codeKeyword()}>from</span>{" "}
              <span className={styles.codeString()}>&quot;react&quot;</span>;<br />
              <br />
              <span className={styles.codeKeyword()}>export default function</span> App() {"{"}
              <br />
              {"  "}
              <span className={styles.codeKeyword()}>const</span> [count] = useState(3);
              <br />
              {"  "}
              <span className={styles.codeKeyword()}>return</span> &lt;b&gt;{t.home.previewVisitsCode}&lt;/b&gt;;
              <br />
              {"}"}
              <br />
            </code>
          </div>
        </div>
        <div className={styles.preview()}>
          <span className={styles.previewStatus()}>{t.home.previewRunning}</span>
          <span className={styles.previewResult()}>{t.home.previewVisits}</span>
        </div>
      </div>
    </figure>
  );
}
