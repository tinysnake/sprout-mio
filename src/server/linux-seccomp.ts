type SeccompArch = "x64" | "arm64";

const AUDIT_ARCH: Record<SeccompArch, number> = {
  x64: 0xc000003e,
  arm64: 0xc00000b7,
};

const DENIED_SYSCALLS: Record<SeccompArch, readonly string[]> = {
  x64: [
    "ptrace",
    "process_vm_readv",
    "process_vm_writev",
    "request_key",
    "add_key",
    "keyctl",
    "io_uring_setup",
    "io_uring_enter",
    "io_uring_register",
    "bpf",
    "perf_event_open",
    "userfaultfd",
    "mount",
    "umount2",
    "pivot_root",
    "unshare",
    "setns",
    "open_by_handle_at",
    "name_to_handle_at",
    "kexec_load",
    "kexec_file_load",
    "init_module",
    "finit_module",
    "delete_module",
    "reboot",
    "swapon",
    "swapoff",
    "acct",
    "settimeofday",
    "clock_settime",
    "mount_setattr",
    "fspick",
    "fsmount",
    "fsconfig",
    "fsopen",
    "move_mount",
    "open_tree",
    "statmount",
    "listmount",
    "open_tree_attr",
  ],
  arm64: [
    "ptrace",
    "process_vm_readv",
    "process_vm_writev",
    "request_key",
    "add_key",
    "keyctl",
    "io_uring_setup",
    "io_uring_enter",
    "io_uring_register",
    "bpf",
    "perf_event_open",
    "userfaultfd",
    "mount",
    "umount2",
    "pivot_root",
    "unshare",
    "setns",
    "open_by_handle_at",
    "name_to_handle_at",
    "kexec_load",
    "kexec_file_load",
    "init_module",
    "finit_module",
    "delete_module",
    "reboot",
    "swapon",
    "swapoff",
    "acct",
    "settimeofday",
    "clock_settime",
    "mount_setattr",
    "fspick",
    "fsmount",
    "fsconfig",
    "fsopen",
    "move_mount",
    "open_tree",
    "statmount",
    "listmount",
    "open_tree_attr",
  ],
};

const SYSCALL_NUMBER: Record<SeccompArch, Record<string, number>> = {
  x64: {
    ptrace: 101,
    process_vm_readv: 310,
    process_vm_writev: 311,
    request_key: 249,
    add_key: 248,
    keyctl: 250,
    io_uring_setup: 425,
    io_uring_enter: 426,
    io_uring_register: 427,
    bpf: 321,
    perf_event_open: 298,
    userfaultfd: 323,
    mount: 165,
    umount2: 166,
    pivot_root: 155,
    unshare: 272,
    setns: 308,
    open_by_handle_at: 304,
    name_to_handle_at: 303,
    kexec_load: 246,
    kexec_file_load: 320,
    init_module: 175,
    finit_module: 313,
    delete_module: 176,
    reboot: 169,
    swapon: 167,
    swapoff: 168,
    acct: 163,
    settimeofday: 164,
    clock_settime: 227,
    mount_setattr: 442,
    fspick: 433,
    fsmount: 432,
    fsconfig: 431,
    fsopen: 430,
    move_mount: 429,
    open_tree: 428,
    statmount: 457,
    listmount: 458,
    open_tree_attr: 467,
  },
  arm64: {
    ptrace: 117,
    process_vm_readv: 270,
    process_vm_writev: 271,
    request_key: 218,
    add_key: 217,
    keyctl: 219,
    io_uring_setup: 425,
    io_uring_enter: 426,
    io_uring_register: 427,
    bpf: 280,
    perf_event_open: 241,
    userfaultfd: 282,
    mount: 40,
    umount2: 39,
    pivot_root: 41,
    unshare: 97,
    setns: 268,
    open_by_handle_at: 265,
    name_to_handle_at: 264,
    kexec_load: 104,
    kexec_file_load: 294,
    init_module: 105,
    finit_module: 273,
    delete_module: 106,
    reboot: 142,
    swapon: 224,
    swapoff: 225,
    acct: 89,
    settimeofday: 170,
    clock_settime: 112,
    mount_setattr: 442,
    fspick: 433,
    fsmount: 432,
    fsconfig: 431,
    fsopen: 430,
    move_mount: 429,
    open_tree: 428,
    statmount: 457,
    listmount: 458,
    open_tree_attr: 467,
  },
};

const BPF_LD_W_ABS = 0x20;
const BPF_JMP_JEQ_K = 0x15;
const BPF_RET_K = 0x06;
const SECCOMP_RET_KILL_PROCESS = 0x80000000;
const SECCOMP_RET_ALLOW = 0x7fff0000;
const SECCOMP_RET_ERRNO_EPERM = 0x00050000 | 1;

type SockFilter = { code: number; jt: number; jf: number; k: number };

function encode(program: readonly SockFilter[]): Buffer {
  const buffer = Buffer.alloc(program.length * 8);
  program.forEach((instruction, index) => {
    const offset = index * 8;
    buffer.writeUInt16LE(instruction.code, offset);
    buffer.writeUInt8(instruction.jt, offset + 2);
    buffer.writeUInt8(instruction.jf, offset + 3);
    buffer.writeUInt32LE(instruction.k >>> 0, offset + 4);
  });
  return buffer;
}

export function deniedSyscallsFor(arch: string): readonly string[] {
  return DENIED_SYSCALLS[arch as SeccompArch] ?? [];
}

export function seccompSyscallNumbersFor(arch: string): Readonly<Record<string, number>> {
  return SYSCALL_NUMBER[arch as SeccompArch] ?? {};
}

/** Returns null on architectures without a syscall table; callers must fail closed. */
export function linuxSeccompFilter(arch: string = process.arch): Buffer | null {
  if (arch !== "x64" && arch !== "arm64") return null;
  const table = SYSCALL_NUMBER[arch];
  const program: SockFilter[] = [
    { code: BPF_LD_W_ABS, jt: 0, jf: 0, k: 4 },
    { code: BPF_JMP_JEQ_K, jt: 1, jf: 0, k: AUDIT_ARCH[arch] },
    { code: BPF_RET_K, jt: 0, jf: 0, k: SECCOMP_RET_KILL_PROCESS },
    { code: BPF_LD_W_ABS, jt: 0, jf: 0, k: 0 },
  ];
  for (const name of DENIED_SYSCALLS[arch]) {
    const number = table[name];
    if (number === undefined) throw new Error(`seccomp syscall number missing: ${name}`);
    program.push(
      { code: BPF_JMP_JEQ_K, jt: 0, jf: 1, k: number },
      { code: BPF_RET_K, jt: 0, jf: 0, k: SECCOMP_RET_ERRNO_EPERM },
    );
  }
  program.push({ code: BPF_RET_K, jt: 0, jf: 0, k: SECCOMP_RET_ALLOW });
  return encode(program);
}
