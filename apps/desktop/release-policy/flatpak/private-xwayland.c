#define _GNU_SOURCE
#include <X11/Xlib.h>
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/landlock.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/random.h>
#include <sys/syscall.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>

static void fail(const char *message) {
    perror(message);
    exit(EXIT_FAILURE);
}

static void write_record(int fd, const void *buffer, size_t bytes) {
    const unsigned char *next = buffer;
    while (bytes != 0) {
        ssize_t n = write(fd, next, bytes);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) fail("writing Xauthority");
        next += n;
        bytes -= (size_t)n;
    }
}

static void write_count(int fd, uint16_t count) {
    const uint16_t encoded = htons(count);
    write_record(fd, &encoded, sizeof(encoded));
}

static void add_authority(const char *path) {
    unsigned char cookie[16];
    const char mechanism[] = "MIT-MAGIC-COOKIE-1";
    const int fd = open(path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
    if (fd == -1) fail("creating Xauthority");
    if (getrandom(cookie, sizeof(cookie), 0) != (ssize_t)sizeof(cookie)) fail("generating Xauthority cookie");
    write_count(fd, UINT16_MAX);
    write_count(fd, 0);
    write_count(fd, 2);
    write_record(fd, "55", 2);
    write_count(fd, sizeof(mechanism) - 1);
    write_record(fd, mechanism, sizeof(mechanism) - 1);
    write_count(fd, sizeof(cookie));
    write_record(fd, cookie, sizeof(cookie));
    if (close(fd) == -1) fail("closing Xauthority");
}

static void start_scoped_session(char **argv) {
    const long abi = syscall(SYS_landlock_create_ruleset, NULL, 0, LANDLOCK_CREATE_RULESET_VERSION);
    if (abi < 6) {
        fputs("Adea's private display requires Linux Landlock ABI 6.\n", stderr);
        exit(EXIT_FAILURE);
    }

    const struct landlock_ruleset_attr rules = { .scoped = LANDLOCK_SCOPE_ABSTRACT_UNIX_SOCKET };
    const int fd = syscall(SYS_landlock_create_ruleset, &rules, sizeof(rules), 0);
    if (fd == -1) fail("scoping X11 client sockets");
    if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) == -1 ||
        syscall(SYS_landlock_restrict_self, fd, 0) == -1)
        fail("isolating X11 client sockets");
    if (close(fd) == -1) fail("closing X11 socket scope");

    const char *session = "/app/libexec/adea-display-session";
    argv[0] = (char *)session;
    execv(session, argv);
    fail("starting private display session");
}

int main(int argc, char **argv) {
    if (argc > 1 && strcmp(argv[1], "--scope") == 0) start_scoped_session(argv + 1);
    if (argc != 2) return EXIT_FAILURE;
    if (strcmp(argv[1], "--ready") == 0) {
        Display *display = XOpenDisplay(NULL);
        if (!display) return EXIT_FAILURE;
        XCloseDisplay(display);
        return EXIT_SUCCESS;
    }
    add_authority(argv[1]);
    const char *directory = "/tmp/.X11-unix";
    if (mkdir(directory, 0700) == -1) {
        if (errno != EEXIST) fail("creating private X11 socket directory");
        struct stat state;
        if (lstat(directory, &state) == -1) fail("inspecting private X11 directory");
        if (!S_ISDIR(state.st_mode) || (state.st_uid != 0 && state.st_uid != geteuid())) {
            errno = EPERM;
            fail("refusing unexpected private X11 directory");
        }
    }
    const int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd == -1) fail("creating private X11 socket");
    const struct sockaddr_un address = { .sun_family = AF_UNIX, .sun_path = "/tmp/.X11-unix/X55" };
    if (bind(fd, (const struct sockaddr *)&address, sizeof(address)) == -1 || listen(fd, 16) == -1)
        fail("binding private X11 socket");
    if (fcntl(fd, F_SETFD, 0) == -1) fail("passing X11 socket to Xwayland");
    char fd_arg[16];
    snprintf(fd_arg, sizeof(fd_arg), "%d", fd);
    const char *args[] = {
        "/app/bin/Xwayland", ":55", "-listenfd", fd_arg, "-geometry", "1280x800",
        "-shm", "-noreset", "-nolisten", "tcp", "-nolisten", "local", "-nolisten", "unix",
        "-xkbdir", "/usr/share/xkeyboard-config-2", "-auth", argv[1], NULL
    };
    execv(args[0], (char *const *)args);
    fail("starting private Xwayland");
}
