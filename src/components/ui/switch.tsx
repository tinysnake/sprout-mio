import { Switch as SwitchPrimitive } from "@base-ui/react/switch";
import { cn } from "cn";

/** 布尔开关：与 Checkbox 分离，只用于立即生效的启用/停用状态。 */
export function Switch({ className, ...props }: SwitchPrimitive.Root.Props) {
  return (
    <SwitchPrimitive.Root
      data-slot="switch"
      className={cn(
        "relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border border-transparent bg-input p-0.5 transition-colors duration-150 outline-none",
        "data-checked:bg-primary",
        "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
        "disabled:cursor-not-allowed disabled:opacity-45",
        className,
      )}
      {...props}
    >
      <SwitchPrimitive.Thumb
        data-slot="switch-thumb"
        className={cn(
          "pointer-events-none block size-4 rounded-full bg-background shadow-sm transition-transform duration-150",
          "data-checked:translate-x-4",
        )}
      />
    </SwitchPrimitive.Root>
  );
}
