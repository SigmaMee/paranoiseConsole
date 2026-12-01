import type { Metadata } from "next";
import { LegalPage, legalStyles as styles } from "../_components/LegalPage";

export const metadata: Metadata = {
  title: "Privacy Policy | Paranoise Console",
  description: "How Paranoise Console collects, uses, stores, and shares personal data.",
};

export default function PrivacyPage() {
  return (
    <LegalPage
      currentPage="privacy"
      eyebrow="Your data"
      title="Privacy Policy"
      intro={
        <>
          Paranoise Console is an internal service for Paranoise Radio residents and administrators.
          This policy explains what personal data Console processes and how you can exercise your rights.
        </>
      }
    >
      <section className={styles.section}>
        <h2>1. Who is responsible for your data</h2>
        <p>
          Paranoise Radio operates Paranoise Console and acts as the controller of personal data processed
          through the service. Questions and privacy requests can be sent to{" "}
          <a href="mailto:paranoise.webradio@gmail.com">paranoise.webradio@gmail.com</a>.
        </p>
      </section>

      <section className={styles.section}>
        <h2>2. Data we process</h2>
        <ul>
          <li><strong>Account data:</strong> name, email address, role, sign-in records, and account status.</li>
          <li>
            <strong>Programme data:</strong> show schedules, descriptions, tags, artwork, audio files, and
            publication records submitted by residents or managed by administrators.
          </li>
          <li>
            <strong>Connected-service data:</strong> account identifiers, authorization tokens, publication
            identifiers, and status information needed to connect services such as Google, Meta, Instagram,
            Facebook, Mixcloud, and Webflow.
          </li>
          <li>
            <strong>Technical and operational data:</strong> browser and device information, IP-derived security
            signals, request logs, upload diagnostics, and service errors.
          </li>
        </ul>
        <p>
          Console does not request your Meta or Google password. Authentication is completed directly with the
          relevant provider, which returns limited authorization credentials to Console.
        </p>
      </section>

      <section className={styles.section}>
        <h2>3. Why we process data</h2>
        <p>We use this data to:</p>
        <ul>
          <li>authenticate residents and administrators and manage access;</li>
          <li>receive, organize, review, archive, and publish radio programme material;</li>
          <li>coordinate the schedule and keep resident and programme information aligned;</li>
          <li>publish authorized content to Paranoise Radio&apos;s website and connected social or media accounts;</li>
          <li>send transactional messages and respond to support or privacy requests; and</li>
          <li>protect the service, diagnose failures, and maintain an operational record of publishing actions.</li>
        </ul>
        <p>
          Where the General Data Protection Regulation applies, processing is based on the operation of our
          relationship with residents, our legitimate interests in running and securing the radio service,
          compliance with legal obligations, and consent where it is specifically requested. You may withdraw
          consent at any time without affecting processing already completed.
        </p>
      </section>

      <section className={styles.section}>
        <h2>4. Services that receive data</h2>
        <p>
          We share data only where necessary to operate Console or carry out an action you or an authorized
          administrator requested. Providers may include Supabase for authentication and database hosting;
          Vercel for application hosting and analytics; Cloudflare for media storage; Google for Calendar and
          Drive connections; Meta for Instagram and Facebook publishing; Mixcloud and Webflow for publication;
          and Resend for transactional email.
        </p>
        <p>
          These providers process data under their own terms and privacy notices. Some providers may process
          data outside your country. Where required, transfers are protected through applicable contractual or
          statutory safeguards. We do not sell personal data.
        </p>
      </section>

      <section className={styles.section}>
        <h2>5. Storage and retention</h2>
        <p>
          Account, submission, and publication records are retained while needed to operate the resident
          programme, preserve the radio archive, meet legal obligations, resolve disputes, and secure the
          service. Connected-service tokens are retained while the integration remains connected and are stored
          in encrypted form where supported by Console. Operational logs and diagnostic information are kept
          only as long as reasonably necessary for security and troubleshooting.
        </p>
        <p>
          Publicly published programme material may remain in the Paranoise archive after an account is closed.
          We assess deletion requests against archival, legal, and third-party publication requirements.
        </p>
      </section>

      <section className={styles.section}>
        <h2>6. Cookies and analytics</h2>
        <p>
          Console uses cookies or similar storage that are necessary for authentication, session security, and
          core functionality. We also use Vercel Analytics to understand aggregate service usage. Console does
          not use third-party advertising cookies.
        </p>
      </section>

      <section className={styles.section}>
        <h2>7. Your choices and rights</h2>
        <p>
          Depending on where you live, you may have rights to access, correct, delete, restrict, or object to
          processing of your personal data, and to receive a portable copy. You may also withdraw consent and
          complain to your local data-protection authority.
        </p>
        <p>
          Send a request to{" "}
          <a href="mailto:paranoise.webradio@gmail.com">paranoise.webradio@gmail.com</a>. We may need to verify
          your identity before completing a request. You can also disconnect Meta, Google, or Mixcloud from the
          relevant connection controls in Console; provider-side access can additionally be revoked in the
          provider&apos;s account settings.
        </p>
      </section>

      <section className={styles.section}>
        <h2>8. Security</h2>
        <p>
          We use access controls, encrypted connections, restricted administrative privileges, and other
          appropriate measures to protect personal data. No online service can guarantee absolute security, so
          please contact us promptly if you believe your account or submitted material has been compromised.
        </p>
      </section>

      <section className={styles.section}>
        <h2>9. Children</h2>
        <p>
          Console is an invitation-only operational service and is not directed to children. Please contact us
          if you believe a child has provided personal data through the service without appropriate permission.
        </p>
      </section>

      <section className={styles.section}>
        <h2>10. Changes to this policy</h2>
        <p>
          We may update this policy when the service or its legal obligations change. The effective date at the
          top of this page identifies the current version. Material changes will be communicated through an
          appropriate channel.
        </p>
      </section>
    </LegalPage>
  );
}
