// Appended only to the test build's session module.
if (new URL(location.href).searchParams.get("p2ptest") === "1") {
  const editor = await import("./doc.js");
  globalThis.__quantaP2P = {
    status: controller.status, peers: controller.peers,
    boardId: () => state.board?.id, roomId: () => room?.id,
    board: () => structuredClone(state.board),
    addObject: editor.addObject, updateObject: editor.updateObject,
    removeObjects: editor.removeObjects, addStroke: editor.addStroke,
    flush: editor.flushSave,
    async inviteLink() {
      await prepareShare();
      start();
      await room.ready;
      return inviteLink();
    },
  };
}
