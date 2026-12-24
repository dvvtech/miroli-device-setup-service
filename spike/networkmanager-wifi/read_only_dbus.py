#!/usr/bin/env python3
"""Stage 1A read-only NetworkManager D-Bus spike for Miroli.

ALLOWLIST (the only D-Bus calls this script can make):
  - org.freedesktop.DBus.Introspectable.Introspect
  - org.freedesktop.DBus.Properties.Get / GetAll
  - org.freedesktop.NetworkManager.Settings.ListConnections
  - org.freedesktop.NetworkManager.Settings.Connection.GetSettings (secrets redacted)
  - org.freedesktop.NetworkManager.GetDevices
  - org.freedesktop.NetworkManager.Device.Wireless.GetAccessPoints (cached AP list only)

There is deliberately NO generic "call arbitrary method" entry point and no
CLI argument can add a method. Forbidden by design (never called here):
AddConnection, AddConnection2, Update, Update2, Delete, ActivateConnection,
DeactivateConnection, RequestScan, Enable, Disable.

Secrets (psk/password/passphrase/secret values) are redacted from all output.
Run unprivileged; read-only Settings calls do not require root.
"""
import json
import sys
import xml.etree.ElementTree as ET

import dbus

NM = "org.freedesktop.NetworkManager"
NM_PATH = "/org/freedesktop/NetworkManager"
SETTINGS_PATH = NM_PATH + "/Settings"
INTROSPECTABLE = "org.freedesktop.DBus.Introspectable"
PROPS = "org.freedesktop.DBus.Properties"
IFACE_NM = NM
IFACE_SETTINGS = NM + ".Settings"
IFACE_CONN = NM + ".Settings.Connection"
IFACE_DEVICE = NM + ".Device"
IFACE_WIRELESS = NM + ".Device.Wireless"
IFACE_ACTIVE = NM + ".Connection.Active"
IFACE_IP4 = NM + ".IP4Config"
IFACE_AP = NM + ".AccessPoint"

SECRET_KEYS = {"psk", "password", "passphrase", "secret", "wep-key0", "wep-key1",
               "wep-key2", "wep-key3", "leap-password"}


def clean(value):
    """JSON-safe copy with D-Bus types annotated, secrets removed."""
    if isinstance(value, dict):
        return {str(k): ("<redacted>" if str(k).lower() in SECRET_KEYS else clean(v))
                for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [clean(v) for v in value]
    if isinstance(value, dbus.Array):
        return clean(list(value))
    if isinstance(value, dbus.Struct):
        return [clean(v) for v in value]
    if isinstance(value, bytes) or isinstance(value, dbus.ByteArray):
        return {"$bytes_hex": bytes(value).hex(), "$utf8_try": _utf8(value)}
    if isinstance(value, dbus.ObjectPath):
        return str(value)
    if isinstance(value, (str, int, float, bool)) or value is None:
        return value
    return str(value)


def _utf8(value):
    try:
        return bytes(value).decode("utf-8")
    except Exception:
        return None


def typename(value):
    return type(value).__name__


def emit(event, **kw):
    print(json.dumps({"event": event, **kw}, default=str), flush=True)


class ReadOnlyNM:
    def __init__(self):
        self.bus = dbus.SystemBus()

    def introspect(self, path):
        obj = self.bus.get_object(NM, str(path))
        xml = obj.Introspect(dbus_interface=INTROSPECTABLE)
        interfaces = []
        root = ET.fromstring(xml)
        for node in root.iter("interface"):
            iface = {"name": node.get("name"), "methods": [], "properties": [], "signals": []}
            for child in node:
                if child.tag == "method":
                    iface["methods"].append({
                        "name": child.get("name"),
                        "args": [{"name": a.get("name"), "type": a.get("type"),
                                  "direction": a.get("direction")} for a in child]})
                elif child.tag == "property":
                    iface["properties"].append({
                        "name": child.get("name"), "type": child.get("type"),
                        "access": child.get("access")})
                elif child.tag == "signal":
                    iface["signals"].append({
                        "name": child.get("name"),
                        "args": [{"name": a.get("name"), "type": a.get("type")} for a in child]})
            interfaces.append(iface)
        return {"path": str(path), "interfaces": interfaces}

    def get_prop(self, path, iface, name):
        obj = self.bus.get_object(NM, str(path))
        return obj.Get(iface, name, dbus_interface=PROPS)

    def get_all_props(self, path, iface):
        obj = self.bus.get_object(NM, str(path))
        return obj.GetAll(iface, dbus_interface=PROPS)

    def list_connections(self):
        settings = self.bus.get_object(NM, SETTINGS_PATH)
        return [str(p) for p in settings.ListConnections(dbus_interface=IFACE_SETTINGS)]

    def get_settings(self, path):
        obj = self.bus.get_object(NM, str(path))
        return obj.GetSettings(dbus_interface=IFACE_CONN)

    def get_devices(self):
        nm = self.bus.get_object(NM, NM_PATH)
        return [str(d) for d in nm.GetDevices(dbus_interface=IFACE_NM)]

    def get_access_points(self, device_path):
        obj = self.bus.get_object(NM, str(device_path))
        return [str(p) for p in obj.GetAccessPoints(dbus_interface=IFACE_WIRELESS)]


def main():
    cli = ReadOnlyNM()
    emit("bus_name_owner", owner="system bus", nm_path=NM_PATH)

    # Introspection of the fixed, well-known NM objects.
    for path in (NM_PATH, SETTINGS_PATH):
        emit("introspect", **cli.introspect(path))

    # NM-level read-only properties.
    nm_props = {}
    for name in ("Version", "VersionInfo", "WirelessEnabled", "NetworkingEnabled",
                 "State", "ActiveConnections", "AllDevices"):
        try:
            value = cli.get_prop(NM_PATH, IFACE_NM, name)
            nm_props[name] = {"type": typename(value), "value": clean(value)}
        except Exception as exc:  # keep going; record the failure verbatim
            nm_props[name] = {"error": str(exc)}
    emit("nm_properties", properties=nm_props)

    # Profiles: paths + redacted settings + per-object introspection.
    profiles = []
    for path in cli.list_connections():
        settings = clean(cli.get_settings(path))
        profiles.append({"path": path, "settings_redacted": settings})
    emit("profiles", count=len(profiles), profiles=profiles)
    for path in cli.list_connections()[:1]:
        emit("introspect", **cli.introspect(path))

    # Devices, wireless device details, cached AP list (no RequestScan).
    devices = []
    for dev_path in cli.get_devices():
        dev = {
            "path": dev_path,
            "interface": clean(cli.get_prop(dev_path, IFACE_DEVICE, "Interface")),
            "device_type": clean(cli.get_prop(dev_path, IFACE_DEVICE, "DeviceType")),
            "state": clean(cli.get_prop(dev_path, IFACE_DEVICE, "State")),
        }
        try:
            dev["all_props"] = clean(cli.get_all_props(dev_path, IFACE_DEVICE))
        except Exception as exc:
            dev["all_props_error"] = str(exc)
        devices.append(dev)
    emit("devices", devices=devices)
    for dev in devices:
        if dev.get("device_type") == 2:  # NM_DEVICE_TYPE_WIFI
            emit("introspect", **cli.introspect(dev["path"]))
            aps = cli.get_access_points(dev["path"])
            emit("wireless_access_points", device=dev["path"], count=len(aps), paths=aps)
            for ap_path in aps[:3]:
                ap_props = clean(cli.get_all_props(ap_path, IFACE_AP))
                emit("access_point_props", path=ap_path, properties=ap_props)
            if aps:
                emit("introspect", **cli.introspect(aps[0]))

    # Active connections + IPv4.
    actives = []
    for act_path in nm_props.get("ActiveConnections", {}).get("value", []):
        act = {"path": str(act_path)}
        for name in ("Connection", "Uuid", "State", "Ip4Config", "Dhcp4Config", "Device"):
            try:
                act[name] = clean(cli.get_prop(act_path, IFACE_ACTIVE, name))
            except Exception as exc:
                act[name] = {"error": str(exc)}
        ip4_path = act.get("Ip4Config")
        if isinstance(ip4_path, str) and ip4_path != "/":
            act["ip4_all_props"] = clean(cli.get_all_props(ip4_path, IFACE_IP4))
            emit("introspect", **cli.introspect(ip4_path))
        emit("introspect", **cli.introspect(act_path))
        actives.append(act)
    emit("active_connections", connections=actives)
    emit("done", note="read-only only; no mutating method was called")


if __name__ == "__main__":
    main()
