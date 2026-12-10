import Image from "next/image";
import { cn } from "@/lib/utils";
import { FORK } from "@/lib/fork";

export function Logo({ className, size = 32 }: { className?: string; size?: number }) {
  return (
    <Image
      src="/tellerklar-logo.png"
      alt={FORK.name}
      width={size}
      height={size}
      className={cn("shrink-0 rounded-lg object-contain", className)}
      priority
    />
  );
}
