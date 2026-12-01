import type { Metadata } from "next";
import { LegalPage, legalStyles as styles } from "../_components/LegalPage";

export const metadata: Metadata = {
  title: "Terms of Service | Paranoise Console",
  description: "Terms governing authorized use of Paranoise Console.",
};

export default function TermsPage() {
  return (
    <LegalPage
      currentPage="terms"
      eyebrow="Using Console"
      title="Terms of Service"
      intro={
        <>
          These terms govern access to Paranoise Console, an invitation-only service used to coordinate and
          publish Paranoise Radio programming. By using Console, you agree to these terms.
        </>
      }
    >
      <section className={styles.section}>
        <h2>1. Access and eligibility</h2>
        <p>
          Console is available only to authorized Paranoise Radio residents, collaborators, and administrators.
          Access is personal and may not be transferred. You must provide accurate account information, protect
          access to your email account and sign-in codes, and notify us promptly of suspected unauthorized use.
        </p>
      </section>

      <section className={styles.section}>
        <h2>2. Permitted use</h2>
        <p>You may use Console only for authorized Paranoise Radio activities. You must not:</p>
        <ul>
          <li>access another person&apos;s account or attempt to bypass access controls;</li>
          <li>upload malware or interfere with the security, availability, or operation of the service;</li>
          <li>use Console to publish unlawful, deceptive, abusive, or infringing material;</li>
          <li>collect data from the service through unauthorized automated means; or</li>
          <li>use connected accounts or publication tools beyond the authority granted to you.</li>
        </ul>
      </section>

      <section className={styles.section}>
        <h2>3. Your submissions</h2>
        <p>
          You retain ownership of material you submit. You confirm that you have the permissions needed to
          upload and publish that material, including music, recordings, artwork, photographs, names,
          descriptions, and other third-party content.
        </p>
        <p>
          You grant Paranoise Radio a non-exclusive, worldwide, royalty-free licence to store, reproduce,
          format, transmit, publish, display, and archive submitted material for operating, promoting, and
          documenting Paranoise Radio and its programmes. This licence continues for material already published
          or incorporated into the radio archive unless removal is required by law or agreed with us.
        </p>
      </section>

      <section className={styles.section}>
        <h2>4. Connected services</h2>
        <p>
          Console can connect to third-party services such as Google, Meta, Instagram, Facebook, Mixcloud,
          Webflow, and email or storage providers. Their own terms and policies apply. We are not responsible for
          changes, restrictions, suspensions, or failures imposed by those services. An authorized
          administrator may disconnect an integration when necessary.
        </p>
      </section>

      <section className={styles.section}>
        <h2>5. Administration and publication</h2>
        <p>
          Authorized administrators may review, edit, schedule, publish, reject, archive, or remove material to
          operate the radio service, meet technical requirements, address rights concerns, or comply with law.
          Submission does not guarantee broadcast or publication at a particular time or on a particular
          platform.
        </p>
      </section>

      <section className={styles.section}>
        <h2>6. Availability and changes</h2>
        <p>
          Console is provided as an operational community service. We may modify, suspend, or discontinue
          features and may perform maintenance without notice where necessary. We do not guarantee uninterrupted
          availability, permanent storage, or successful delivery to third-party platforms. Keep copies of
          material that you need to preserve independently.
        </p>
      </section>

      <section className={styles.section}>
        <h2>7. Suspension and termination</h2>
        <p>
          We may restrict or end access if you leave the resident programme, misuse Console, create security or
          legal risk, or materially breach these terms. You may ask us to close your account by emailing{" "}
          <a href="mailto:paranoise.webradio@gmail.com">paranoise.webradio@gmail.com</a>. Account closure and
          deletion requests are handled in accordance with our <a href="/privacy">Privacy Policy</a>.
        </p>
      </section>

      <section className={styles.section}>
        <h2>8. Disclaimers and responsibility</h2>
        <p>
          To the extent permitted by applicable law, Console is provided “as is” and “as available,” without
          warranties that it will be error-free or meet every requirement. Paranoise Radio is not responsible
          for indirect or consequential loss caused by service interruptions, third-party platforms, or
          unauthorized use outside its reasonable control. Nothing in these terms excludes responsibility that
          cannot legally be excluded.
        </p>
      </section>

      <section className={styles.section}>
        <h2>9. Privacy</h2>
        <p>
          Our <a href="/privacy">Privacy Policy</a> explains how Console processes personal data and forms part
          of these terms.
        </p>
      </section>

      <section className={styles.section}>
        <h2>10. Changes and contact</h2>
        <p>
          We may update these terms as Console develops. The effective date at the top identifies the current
          version. Continued use after an update means you accept the revised terms. Questions can be sent to{" "}
          <a href="mailto:paranoise.webradio@gmail.com">paranoise.webradio@gmail.com</a>.
        </p>
      </section>
    </LegalPage>
  );
}
