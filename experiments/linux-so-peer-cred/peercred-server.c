#define _GNU_SOURCE
#include <errno.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>

int main(int argc, char **argv) {
    if (argc != 3) return 64;
    const char *path = argv[1];
    char *end = NULL;
    unsigned long expected = strtoul(argv[2], &end, 10);
    if (!end || *end != '\0') return 64;

    int listener = socket(AF_UNIX, SOCK_STREAM, 0);
    if (listener < 0) return 1;
    struct sockaddr_un address = {0};
    address.sun_family = AF_UNIX;
    if (strlen(path) >= sizeof(address.sun_path)) return 65;
    memcpy(address.sun_path, path, strlen(path) + 1);
    socklen_t address_length = (socklen_t)(offsetof(struct sockaddr_un, sun_path) + strlen(path) + 1);
    if (bind(listener, (struct sockaddr *)&address, address_length) < 0) return 2;
    if (chmod(path, 0666) < 0) { close(listener); unlink(path); return 3; }
    if (listen(listener, 1) < 0) { close(listener); unlink(path); return 4; }

    int peer = accept(listener, NULL, NULL);
    if (peer < 0) { close(listener); unlink(path); return 5; }
    struct ucred credentials;
    socklen_t credentials_length = sizeof(credentials);
    if (getsockopt(peer, SOL_SOCKET, SO_PEERCRED, &credentials, &credentials_length) < 0) {
        close(peer); close(listener); unlink(path); return 6;
    }
    int accepted = (unsigned long)credentials.uid == expected;
    char response[128];
    int length = snprintf(response, sizeof(response), "%s pid=%ld uid=%lu gid=%lu\n",
                          accepted ? "accepted" : "rejected", (long)credentials.pid,
                          (unsigned long)credentials.uid, (unsigned long)credentials.gid);
    ssize_t written = write(peer, response, (size_t)length);
    if (written != length) {
        close(peer);
        close(listener);
        unlink(path);
        return 7;
    }
    close(peer);
    close(listener);
    unlink(path);
    return accepted ? 0 : 3;
}
