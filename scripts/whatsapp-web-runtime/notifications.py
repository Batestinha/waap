"""Account-private desktop notification endpoint, including service-worker alerts."""
import itertools
import signal
from gi.repository import Gio, GLib

NAME = "org.freedesktop.Notifications"
PATH = "/org/freedesktop/Notifications"
SPEC = """<node><interface name="org.freedesktop.Notifications">
<method name="GetCapabilities"><arg direction="out" type="as"/></method>
<method name="GetServerInformation"><arg direction="out" type="s"/><arg direction="out" type="s"/><arg direction="out" type="s"/><arg direction="out" type="s"/></method>
<method name="Notify"><arg direction="in" type="s"/><arg direction="in" type="u"/><arg direction="in" type="s"/><arg direction="in" type="s"/><arg direction="in" type="s"/><arg direction="in" type="as"/><arg direction="in" type="a{sv}"/><arg direction="in" type="i"/><arg direction="out" type="u"/></method>
<method name="CloseNotification"><arg direction="in" type="u"/></method>
<signal name="ActionInvoked"><arg type="u"/><arg type="s"/></signal>
<signal name="NotificationClosed"><arg type="u"/><arg type="u"/></signal>
</interface></node>"""
identifiers = itertools.count(1)


def call(bus, sender, path, interface, method, parameters, invocation):
    if method == "GetCapabilities":
        result = GLib.Variant("(as)", (["body", "actions"],))
    elif method == "GetServerInformation":
        result = GLib.Variant("(ssss)", ("WABP", "WABP", "1", "1.2"))
    elif method == "Notify":
        # Only read the replacement ID. The sender, title, body and hints stay on this bus.
        identifier = parameters.get_child_value(1).get_uint32() or next(identifiers)
        print("show", identifier, flush=True)
        result = GLib.Variant("(u)", (identifier,))
    elif method == "CloseNotification":
        identifier = parameters.get_child_value(0).get_uint32()
        print("close", identifier, flush=True)
        bus.emit_signal(None, PATH, NAME, "NotificationClosed", GLib.Variant("(uu)", (identifier, 3)))
        result = GLib.Variant("()", ())
    else:
        invocation.return_dbus_error(NAME + ".Error", "Unsupported method")
        return
    invocation.return_value(result)


def ready(_connection, _name):
    print("ready", flush=True)


bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
description = Gio.DBusNodeInfo.new_for_xml(SPEC)
bus.register_object(PATH, description.interfaces[0], call, None, None)
Gio.bus_own_name_on_connection(bus, NAME, Gio.BusNameOwnerFlags.NONE, ready, None)
loop = GLib.MainLoop()
GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, signal.SIGTERM, lambda: (loop.quit(), False)[1])
loop.run()
