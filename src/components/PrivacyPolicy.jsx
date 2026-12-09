import { theme, cardStyle } from "../constants/theme";

const LAST_UPDATED = "December 2026";

export default function PrivacyPolicy() {
  return (
    <div style={{ maxWidth: 760, margin: "0 auto", ...cardStyle, padding: 24, lineHeight: 1.6 }}>
      <h2 style={{ margin: "0 0 4px", fontSize: 22 }}>Privacy Policy</h2>
      <p style={{ color: theme.dim, fontSize: 12, margin: "0 0 20px" }}>Last updated {LAST_UPDATED}</p>

      <p style={{ fontSize: 14, margin: "0 0 16px" }}>
        Fantasy Life Hub is a private fantasy league scoreboard. This page covers what data
        is collected from visitors and why.
      </p>

      <h3 style={{ fontSize: 15, margin: "20px 0 8px" }}>Analytics</h3>
      <p style={{ fontSize: 14, margin: "0 0 10px", color: theme.dim }}>
        We use Mixpanel to understand how the league uses the site (which tabs get viewed,
        draft activity, etc.). Visitors who aren't signed in are tracked only by a
        device-generated ID, so we don't know who you are. If you sign in, your activity is
        linked to your league member ID (or, for a commissioner who hasn't picked a member, an
        internal account ID), and your Google account email is attached to that Mixpanel
        profile. There are no ads or advertising trackers on this site.
      </p>

      <h3 style={{ fontSize: 15, margin: "20px 0 8px" }}>Account sign-in</h3>
      <p style={{ fontSize: 14, margin: "0 0 10px", color: theme.dim }}>
        Signing in is optional; anyone can view the site without an account. League members and
        the commissioner can sign in with Google via Supabase Auth so the site knows which
        member a device belongs to. Signing out clears that link on the device.
      </p>

      <h3 style={{ fontSize: 15, margin: "20px 0 8px" }}>Push notifications</h3>
      <p style={{ fontSize: 14, margin: "0 0 10px", color: theme.dim }}>
        If you turn on notifications, we store your browser's push subscription (and your
        member ID, if you're signed in) so we can send score updates. Turning notifications
        off deletes it.
      </p>

      <h3 style={{ fontSize: 15, margin: "20px 0 8px" }}>Payments</h3>
      <p style={{ fontSize: 14, margin: "0 0 10px", color: theme.dim }}>
        If a league member chooses to unlock a paywalled scoreboard row, payment is processed
        directly by PayPal. We don't receive or store your card details.
      </p>

      <h3 style={{ fontSize: 15, margin: "20px 0 8px" }}>What we don't do</h3>
      <p style={{ fontSize: 14, margin: "0 0 10px", color: theme.dim }}>
        We don't sell your data. We don't collect anything you type into search or note fields
        on this site — those stay local to your session.
      </p>

      <h3 style={{ fontSize: 15, margin: "20px 0 8px" }}>Contact</h3>
      <p style={{ fontSize: 14, margin: 0, color: theme.dim }}>
        Questions about this policy? Contact the league commissioner at{" "}
        <a href="mailto:flstaff@gmail.com" style={{ color: theme.acc }}>flstaff@gmail.com</a>.
      </p>
    </div>
  );
}
