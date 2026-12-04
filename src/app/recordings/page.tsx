import type { Metadata } from "next";
import { RecordingsClient } from "~/components/recordings/RecordingsClient";

// Device-local content, so there is nothing here for a search index
export const metadata: Metadata = {
  title: "My recordings",
  description: "Listen back to the turns you recorded, saved on this device.",
  robots: { index: false, follow: false },
};

export default function RecordingsPage() {
  return <RecordingsClient />;
}
