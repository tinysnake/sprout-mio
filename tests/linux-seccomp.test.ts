import { describe, expect, it } from "vite-plus/test";
import {
  deniedSyscallsFor,
  linuxSeccompFilter,
  seccompSyscallNumbersFor,
} from "../src/server/linux-seccomp";

function decode(buffer: Buffer): Array<{ code: number; jt: number; jf: number; k: number }> {
  const program: Array<{ code: number; jt: number; jf: number; k: number }> = [];
  for (let offset = 0; offset < buffer.length; offset += 8) {
    program.push({
      code: buffer.readUInt16LE(offset),
      jt: buffer.readUInt8(offset + 2),
      jf: buffer.readUInt8(offset + 3),
      k: buffer.readUInt32LE(offset + 4),
    });
  }
  return program;
}

describe("linux seccomp filter", () => {
  it("rejects unsupported architectures", () => {
    expect(linuxSeccompFilter("ia32")).toBeNull();
    expect(linuxSeccompFilter("ppc64")).toBeNull();
    expect(linuxSeccompFilter("x64")).not.toBeNull();
    expect(linuxSeccompFilter("arm64")).not.toBeNull();
  });

  it("pins the audit architecture and denies each listed syscall with EPERM", () => {
    for (const [arch, auditArch, firstDenied] of [
      ["x64", 0xc000003e, 101],
      ["arm64", 0xc00000b7, 117],
    ] as const) {
      const buffer = linuxSeccompFilter(arch)!;
      const program = decode(buffer);
      const numbers = seccompSyscallNumbersFor(arch);
      const denied = deniedSyscallsFor(arch);
      expect(program[0]).toMatchObject({ code: 0x20, k: 4 });
      expect(program[1]).toMatchObject({ code: 0x15, jt: 1, jf: 0, k: auditArch });
      expect(program[2]).toMatchObject({ code: 0x06, k: 0x80000000 });
      expect(program[3]).toMatchObject({ code: 0x20, k: 0 });
      expect(program[4]).toMatchObject({ code: 0x15, k: firstDenied });
      expect(program[5]).toMatchObject({ code: 0x06, k: 0x00050001 });
      denied.forEach((name, index) => {
        const jump = program[4 + index * 2];
        const deny = program[5 + index * 2];
        expect(jump).toMatchObject({ code: 0x15, jt: 0, jf: 1, k: numbers[name] });
        expect(deny).toMatchObject({ code: 0x06, k: 0x00050001 });
        expect(deny.k).toBe(0x00050001);
      });
      expect(program.at(-1)).toMatchObject({ code: 0x06, k: 0x7fff0000 });
      expect(program.length).toBe(4 + denied.length * 2 + 1);
    }
  });

  it("keeps architecture-specific syscall numbers distinct where they differ", () => {
    const x64 = seccompSyscallNumbersFor("x64");
    const arm64 = seccompSyscallNumbersFor("arm64");
    expect(x64.ptrace).toBe(101);
    expect(arm64.ptrace).toBe(117);
    expect(x64.mount).toBe(165);
    expect(arm64.mount).toBe(40);
    expect(x64.bpf).toBe(321);
    expect(arm64.bpf).toBe(280);
    expect(x64.open_tree_attr).toBe(467);
    expect(arm64.open_tree_attr).toBe(467);
    expect(x64.io_uring_setup).toBe(425);
    expect(arm64.io_uring_setup).toBe(425);
    expect(deniedSyscallsFor("x64")).toContain("open_tree_attr");
    expect(deniedSyscallsFor("arm64")).toContain("statmount");
    expect(deniedSyscallsFor("ia32")).toEqual([]);
  });
});
