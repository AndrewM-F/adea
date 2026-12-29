#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <unistd.h>

// Runs a program on the computer from inside Adea's Flatpak:
//
//   adea-host-spawn <directory> <attached|detached> <program> [argument...]
//
// The program gets exactly this process's environment. It goes over a descriptor, because
// flatpak-spawn's --env would put provider keys on a command line every user can read. Descriptors
// past stderr that were handed to this process are handed on under the same numbers.

extern char **environ;

static void fail(const char *message) {
    perror(message);
    exit(127);
}

static int environment_descriptor(void) {
    const int fd = memfd_create("adea-environment", 0);
    if (fd == -1) fail("adea-host-spawn: environment");
    FILE *file = fdopen(dup(fd), "w");
    if (!file) fail("adea-host-spawn: environment");
    for (char **entry = environ; *entry; entry++)
        if (strchr(*entry, '=') && fwrite(*entry, strlen(*entry) + 1, 1, file) != 1)
            fail("adea-host-spawn: environment");
    if (fclose(file) != 0 || lseek(fd, 0, SEEK_SET) == -1) fail("adea-host-spawn: environment");
    return fd;
}

int main(int argc, char **argv) {
    if (argc < 4) {
        fputs("usage: adea-host-spawn <directory> <attached|detached> <program> [argument...]\n", stderr);
        return 127;
    }
    enum { FORWARDED = 32 };
    char **command = calloc((size_t)argc + FORWARDED + 8, sizeof(char *));
    if (!command) fail("adea-host-spawn");
    int count = 0;
    command[count++] = "/usr/bin/flatpak-spawn";
    command[count++] = "--host";
    command[count++] = "--clear-env";
    if (strcmp(argv[2], "attached") == 0) command[count++] = "--watch-bus";
    if (asprintf(&command[count++], "--directory=%s", argv[1]) == -1) fail("adea-host-spawn");
    for (int fd = 3; fd < 3 + FORWARDED; fd++) {
        const int flags = fcntl(fd, F_GETFD);
        if (flags != -1 && !(flags & FD_CLOEXEC) &&
            asprintf(&command[count++], "--forward-fd=%d", fd) == -1)
            fail("adea-host-spawn");
    }
    if (asprintf(&command[count++], "--env-fd=%d", environment_descriptor()) == -1)
        fail("adea-host-spawn");
    command[count++] = "--";
    for (int i = 3; i < argc; i++) command[count++] = argv[i];
    // flatpak-spawn itself talks to the sandbox's own bus, whatever the program is told.
    char *own[] = {"DBUS_SESSION_BUS_ADDRESS=unix:path=/run/flatpak/bus", NULL};
    execve(command[0], command, own);
    fail("adea-host-spawn: flatpak-spawn");
}
