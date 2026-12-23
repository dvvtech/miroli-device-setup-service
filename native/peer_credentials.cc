#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <node_api.h>
#include <uv.h>

#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>
#include <fcntl.h>
#include <errno.h>
#include <stddef.h>
#include <string.h>
#include <stdlib.h>

struct PeerServer {
  napi_env env;
  uv_poll_t poll;
  int fd;
  napi_ref callback;
  bool closing;
  uid_t allowed_uids[64];
  size_t uid_count;
  gid_t allowed_gids[64];
  size_t gid_count;
};

static napi_value MakeError(napi_env env, const char* message, int code) {
  napi_value text, error, number;
  napi_create_string_utf8(env, message, NAPI_AUTO_LENGTH, &text);
  napi_create_error(env, nullptr, text, &error);
  napi_create_int32(env, code, &number);
  napi_set_named_property(env, error, "errno", number);
  return error;
}

template <typename Id>
static bool ReadIdArray(napi_env env, napi_value value, Id* ids, size_t* count) {
  bool is_array = false;
  if (napi_is_array(env, value, &is_array) != napi_ok || !is_array) return false;
  uint32_t length = 0;
  if (napi_get_array_length(env, value, &length) != napi_ok || length == 0 || length > 64) return false;
  *count = 0;
  for (uint32_t index = 0; index < length; ++index) {
    napi_value item;
    uint32_t number = 0;
    if (napi_get_element(env, value, index, &item) != napi_ok
        || napi_get_value_uint32(env, item, &number) != napi_ok) return false;
    ids[(*count)++] = static_cast<Id>(number);
  }
  return true;
}

template <typename Id>
static bool Contains(const Id* ids, size_t count, Id value) {
  for (size_t index = 0; index < count; ++index) if (ids[index] == value) return true;
  return false;
}

static void ClosePoll(uv_handle_t* handle) {
  PeerServer* server = static_cast<PeerServer*>(handle->data);
  if (server->fd >= 0) close(server->fd);
  napi_delete_reference(server->env, server->callback);
  delete server;
}

static void OnPoll(uv_poll_t* poll, int status, int events) {
  PeerServer* server = static_cast<PeerServer*>(poll->data);
  if (status < 0 || (events & UV_READABLE) == 0 || server->closing) return;

  for (;;) {
    int peer = accept4(server->fd, nullptr, nullptr, SOCK_CLOEXEC | SOCK_NONBLOCK);
    if (peer < 0) {
      if (errno == EINTR) continue;
      return;
    }

    struct ucred credentials = {};
    socklen_t length = sizeof(credentials);
    if (getsockopt(peer, SOL_SOCKET, SO_PEERCRED, &credentials, &length) != 0
        || length != sizeof(credentials) || credentials.pid <= 0
        || credentials.uid == static_cast<uid_t>(-1)
        || credentials.gid == static_cast<gid_t>(-1)) {
      close(peer);
      continue;
    }
    if (!Contains(server->allowed_uids, server->uid_count, credentials.uid)
        || !Contains(server->allowed_gids, server->gid_count, credentials.gid)) {
      close(peer);
      continue;
    }

    napi_value callback, global, object, value;
    if (napi_get_reference_value(server->env, server->callback, &callback) != napi_ok
        || napi_get_global(server->env, &global) != napi_ok
        || napi_create_object(server->env, &object) != napi_ok) {
      close(peer);
      continue;
    }
    napi_create_int32(server->env, peer, &value);
    napi_set_named_property(server->env, object, "fd", value);
    napi_create_int32(server->env, credentials.pid, &value);
    napi_set_named_property(server->env, object, "pid", value);
    napi_create_uint32(server->env, credentials.uid, &value);
    napi_set_named_property(server->env, object, "uid", value);
    napi_create_uint32(server->env, credentials.gid, &value);
    napi_set_named_property(server->env, object, "gid", value);
    napi_get_boolean(server->env, true, &value);
    napi_set_named_property(server->env, object, "supported", value);
    napi_get_boolean(server->env, true, &value);
    napi_set_named_property(server->env, object, "accepted", value);
    napi_call_function(server->env, global, callback, 1, &object, nullptr);
  }
}

static void CloseServer(napi_env env, void* data, void*) {
  PeerServer* server = static_cast<PeerServer*>(data);
  if (server->closing) return;
  server->closing = true;
  uv_poll_stop(&server->poll);
  uv_close(reinterpret_cast<uv_handle_t*>(&server->poll), ClosePoll);
  (void)env;
}

static napi_value CloseMethod(napi_env env, napi_callback_info info) {
  size_t argc = 0;
  napi_value self;
  void* data = nullptr;
  napi_get_cb_info(env, info, &argc, nullptr, &self, &data);
  PeerServer* server = static_cast<PeerServer*>(data);
  if (server && !server->closing) CloseServer(env, server, nullptr);
  napi_value undefined;
  napi_get_undefined(env, &undefined);
  return undefined;
}

static napi_value Start(napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value args[4];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc != 4) {
    napi_throw_type_error(env, nullptr, "start(path, allowedUids, allowedGids, callback) requires four arguments");
    return nullptr;
  }

  size_t path_length = 0;
  if (napi_get_value_string_utf8(env, args[0], nullptr, 0, &path_length) != napi_ok
      || path_length == 0 || path_length >= sizeof(((sockaddr_un*)nullptr)->sun_path)) {
    napi_throw_type_error(env, nullptr, "socket path is invalid or too long");
    return nullptr;
  }
  char path[sizeof(((sockaddr_un*)nullptr)->sun_path)] = {};
  napi_get_value_string_utf8(env, args[0], path, sizeof(path), &path_length);

  uid_t allowed_uids[64];
  gid_t allowed_gids[64];
  size_t uid_count = 0;
  size_t gid_count = 0;
  if (!ReadIdArray(env, args[1], allowed_uids, &uid_count)
      || !ReadIdArray(env, args[2], allowed_gids, &gid_count)) {
    napi_throw_type_error(env, nullptr, "explicit non-empty allowed UID and GID lists are required");
    return nullptr;
  }
  napi_valuetype callback_type;
  if (napi_typeof(env, args[3], &callback_type) != napi_ok || callback_type != napi_function) {
    napi_throw_type_error(env, nullptr, "callback must be a function");
    return nullptr;
  }

  int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
  if (fd < 0) { napi_throw(env, MakeError(env, "socket() failed", errno)); return nullptr; }
  sockaddr_un address = {};
  address.sun_family = AF_UNIX;
  memcpy(address.sun_path, path, path_length + 1);
  socklen_t address_length = static_cast<socklen_t>(offsetof(sockaddr_un, sun_path) + path_length + 1);
  if (bind(fd, reinterpret_cast<sockaddr*>(&address), address_length) != 0) {
    int saved = errno;
    close(fd);
    napi_throw(env, MakeError(env, "bind() failed", saved));
    return nullptr;
  }
  if (listen(fd, 128) != 0) {
    int saved = errno;
    close(fd);
    unlink(path);
    napi_throw(env, MakeError(env, "listen() failed", saved));
    return nullptr;
  }

  PeerServer* server = new PeerServer{env, {}, fd, nullptr, false, {}, uid_count, {}, gid_count};
  memcpy(server->allowed_uids, allowed_uids, uid_count * sizeof(uid_t));
  memcpy(server->allowed_gids, allowed_gids, gid_count * sizeof(gid_t));
  napi_create_reference(env, args[3], 1, &server->callback);
  uv_loop_t* loop = nullptr;
  napi_get_uv_event_loop(env, &loop);
  if (!loop || uv_poll_init(loop, &server->poll, fd) != 0) {
    close(fd);
    unlink(path);
    napi_delete_reference(env, server->callback);
    delete server;
    napi_throw_error(env, nullptr, "could not register Unix listener with the Node event loop");
    return nullptr;
  }
  server->poll.data = server;
  if (uv_poll_start(&server->poll, UV_READABLE, OnPoll) != 0) {
    server->closing = true;
    uv_close(reinterpret_cast<uv_handle_t*>(&server->poll), ClosePoll);
    unlink(path);
    napi_throw_error(env, nullptr, "could not monitor Unix listener");
    return nullptr;
  }

  napi_value result, close_fn;
  napi_create_object(env, &result);
  napi_create_function(env, "close", NAPI_AUTO_LENGTH, CloseMethod, server, &close_fn);
  napi_set_named_property(env, result, "close", close_fn);
  return result;
}

static napi_value Init(napi_env env, napi_value exports) {
  napi_value start;
  napi_create_function(env, "start", NAPI_AUTO_LENGTH, Start, nullptr, &start);
  napi_set_named_property(env, exports, "start", start);
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
