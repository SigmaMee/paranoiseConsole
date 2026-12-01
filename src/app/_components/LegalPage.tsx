import Image from "next/image";
import Link from "next/link";
import type { ReactNode } from "react";
import styles from "../legal.module.css";

type LegalPageProps = {
  currentPage: "privacy" | "terms";
  eyebrow: string;
  title: string;
  intro: ReactNode;
  children: ReactNode;
};

export function LegalPage({ currentPage, eyebrow, title, intro, children }: LegalPageProps) {
  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <a className={styles.brand} href="https://www.paranoiseradio.com">
          <Image
            className={styles.logo}
            src="/branding/navbar-logo.png"
            alt="Paranoise Radio"
            width={256}
            height={55}
            priority
          />
          <span className={styles.productName}>Console</span>
        </a>
        <nav className={styles.nav} aria-label="Legal pages">
          <Link href="/privacy" aria-current={currentPage === "privacy" ? "page" : undefined}>
            Privacy
          </Link>
          <Link href="/terms" aria-current={currentPage === "terms" ? "page" : undefined}>
            Terms
          </Link>
        </nav>
      </header>

      <main className={styles.main}>
        <p className={styles.eyebrow}>{eyebrow}</p>
        <h1 className={styles.title}>{title}</h1>
        <p className={styles.updated}>Effective 1 December 2026</p>
        <div className={styles.intro}>{intro}</div>
        <div className={styles.content}>{children}</div>
      </main>

      <footer className={styles.footer}>
        <span>Paranoise Radio</span>
        <a href="mailto:paranoise.webradio@gmail.com">paranoise.webradio@gmail.com</a>
      </footer>
    </div>
  );
}

export { styles as legalStyles };
