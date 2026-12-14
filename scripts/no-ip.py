"""Run a command under an inherited Linux seccomp filter that denies non-Unix sockets."""
import ctypes as c
import errno
import os
import socket
import sys


class Argument(c.Structure):
    _fields_ = [
        ("arg", c.c_uint), ("op", c.c_int),
        ("datum_a", c.c_uint64), ("datum_b", c.c_uint64),
    ]


def checked(result):
    if result < 0:
        raise OSError(-result, os.strerror(-result))


def restrict_sockets():
    lib = c.CDLL("libseccomp.so.2")
    lib.seccomp_init.argtypes = [c.c_uint32]
    lib.seccomp_init.restype = c.c_void_p
    lib.seccomp_syscall_resolve_name.argtypes = [c.c_char_p]
    lib.seccomp_rule_add_array.argtypes = [
        c.c_void_p, c.c_uint32, c.c_int, c.c_uint, c.POINTER(Argument),
    ]
    lib.seccomp_load.argtypes = [c.c_void_p]
    lib.seccomp_release.argtypes = [c.c_void_p]

    allow = 0x7fff0000
    deny = 0x00050000 | errno.EPERM
    compare_not_equal = 1
    context = lib.seccomp_init(allow)
    if not context:
        raise RuntimeError("Could not initialize seccomp")
    try:
        unix_only = Argument(0, compare_not_equal, socket.AF_UNIX, 0)
        for name in [b"socket", b"socketpair"]:
            syscall = lib.seccomp_syscall_resolve_name(name)
            checked(lib.seccomp_rule_add_array(context, deny, syscall, 1, c.byref(unix_only)))
        # io_uring can submit socket operations outside the socket syscall.
        syscall = lib.seccomp_syscall_resolve_name(b"io_uring_setup")
        checked(lib.seccomp_rule_add_array(context, deny, syscall, 0, None))
        checked(lib.seccomp_load(context))
    finally:
        lib.seccomp_release(context)


if __name__ == "__main__":
    if len(sys.argv) < 2:
        sys.exit("Usage: no-ip.py <command> [args...]")
    restrict_sockets()
    for family in [socket.AF_INET, socket.AF_INET6]:
        try:
            with socket.socket(family):
                sys.exit("IP sockets are unexpectedly available")
        except OSError as error:
            if error.errno != errno.EPERM:
                raise
    with socket.socket(socket.AF_UNIX):
        pass
    os.execvp(sys.argv[1], sys.argv[1:])
