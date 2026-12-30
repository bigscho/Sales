import { SolomonConfirmsClient } from "./SolomonConfirmsClient";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Solomon confirms",
  referrer: "no-referrer" as const,
  robots: { index: false, follow: false },
};

export default function SolomonConfirmsPage() {
  return <SolomonConfirmsClient />;
}
