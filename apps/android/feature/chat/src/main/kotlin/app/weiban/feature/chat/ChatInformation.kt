package app.weiban.feature.chat

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import app.weiban.contracts.*
import app.weiban.data.*
import app.weiban.designsystem.tokens.WbSpace
import kotlinx.coroutines.*
import kotlinx.serialization.json.*

private class InformationActions(
    val repository: SessionRepository,
    private val runtime: ChatRuntime,
    val owner: OwnerRecord,
    private val scope: CoroutineScope,
) {
    var pending by mutableStateOf(false)
    var error by mutableStateOf<String?>(null)
    var saved by mutableStateOf(false)
    var notice by mutableStateOf<String?>(null)

    fun change(
        after: () -> Unit = {},
        failed: () -> Unit = {},
        synchronize: Boolean = true,
        operation: suspend () -> Unit,
    ) {
        if (pending) return
        pending = true
        error = null
        saved = false
        notice = null
        scope.launch {
            try {
                userAction({
                    error = it
                    failed()
                }) {
                    operation()
                    if (synchronize) runtime.history.synchronize(owner)
                    saved = true
                    after()
                }
            } finally {
                pending = false
            }
        }
    }

    suspend fun <T> call(
        endpoint: ContractEndpoint<T>,
        id: String,
        body: JsonElement,
    ): T = repository.call(endpoint, params = mapOf("characterId" to id), body = body, options = SessionCallOptions(owner = owner))

    suspend fun updateState(
        id: String,
        body: JsonElement,
    ) {
        repository.call(
            Endpoints.chatEndpointsUpdateState,
            params = mapOf("conversationId" to id),
            body = body,
            options = SessionCallOptions(owner = owner),
        )
    }

    suspend fun clear(id: String) = runtime.history.clear(owner, id)

    suspend fun remove(
        id: String,
        mode: String,
    ) {
        repository.call(
            Endpoints.contactsEndpointsRemove,
            params = mapOf("characterId" to id),
            query = mapOf("mode" to mode),
            options = SessionCallOptions(owner = owner),
        )
    }
}

internal data class InformationNavigation(
    val back: () -> Unit,
    val models: () -> Unit = {},
    val createGroup: () -> Unit = {},
)

@Composable internal fun ChatInformation(
    repository: SessionRepository,
    runtime: ChatRuntime,
    owner: OwnerRecord,
    state: ClientSyncState,
    conversation: Conversation,
    navigation: InformationNavigation,
    onRemoved: () -> Unit,
    onAsk: (String) -> Unit = {},
    onOpenProfile: (String) -> Unit = {},
    startOnTimeline: Boolean = false,
    onTimelineOpened: () -> Unit = {},
) {
    val characterId = conversation.participants.find { it.kind == "character" }?.refId ?: return
    val contact = state.contacts.find { it.characterId == characterId }
    var memoryPage by remember(owner, characterId) { mutableStateOf(false) }
    var timelinePage by remember(owner, characterId) { mutableStateOf(false) }
    LaunchedEffect(startOnTimeline) {
        if (startOnTimeline) {
            timelinePage = true
            onTimelineOpened()
        }
    }
    var voicePage by remember(owner, characterId) { mutableStateOf(false) }
    var modelPage by remember(owner, characterId) { mutableStateOf(false) }
    if (modelPage) {
        CharacterModelPage(repository, owner, characterId) { modelPage = false }
        return
    }
    if (memoryPage) {
        MemoryManagement(repository, owner, characterId) { memoryPage = false }
        return
    }
    val names = characterNames(repository, listOf(characterId))
    if (timelinePage) {
        CharacterTimeline(
            repository,
            owner,
            characterId,
            contact?.remark ?: names[characterId].orEmpty(),
            { timelinePage = false },
            onAsk = {
                timelinePage = false
                onAsk(it)
            },
            onOpenCharacter = onOpenProfile,
        )
        return
    }
    var searchPage by remember(owner, characterId) { mutableStateOf(false) }
    var supplementPage by remember(owner, characterId) { mutableStateOf(false) }
    if (supplementPage) {
        SupplementPage(repository, owner, characterId) { supplementPage = false }
        return
    }
    if (searchPage) {
        ConversationSearchScreen(repository, owner, state, conversation.conversationId) { searchPage = false }
        return
    }
    val scope = rememberCoroutineScope()
    val actions = remember(owner, conversation.conversationId) { InformationActions(repository, runtime, owner, scope) }
    val companion =
        remote("${owner.sessionId}:$characterId") {
            repository.call(
                Endpoints.companionEndpointsGetForCharacter,
                params = mapOf("characterId" to characterId),
                options = SessionCallOptions(owner = owner),
            )
        }
    if (voicePage) {
        VoiceTonePage(repository, owner, characterId, companion.data?.voiceId) {
            voicePage = false
            companion.refresh()
        }
        return
    }
    app.weiban.designsystem.WbNavBar("聊天信息", { if (!actions.pending) navigation.back() })
    val profiles = characterProfiles(repository, listOf(characterId))
    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(WbSpace.S5),
        verticalArrangement = Arrangement.spacedBy(WbSpace.S3),
    ) {
        ProfileEntryRow(
            repository,
            owner,
            characterId,
            contact?.remark ?: names[characterId].orEmpty(),
            profiles[characterId]?.avatar,
        ) { onOpenProfile(characterId) }
        TextButton(onClick = navigation.createGroup, enabled = !actions.pending) { Text("＋ 发起群聊") }
        Text(title(state, conversation, names))
        InformationPreferences(actions, conversation, companion, characterId)
        Text("聊天模型", style = MaterialTheme.typography.titleSmall)
        CharacterModelRow(repository, owner, characterId, !actions.pending) { modelPage = true }
        companion.data?.let { settings ->
            InformationMemoryMode(actions, companion, characterId, settings.memoryMode ?: "model_window")
        }
        Text("和 TA 一起用", style = MaterialTheme.typography.titleSmall)
        TogetherRow(characterId)
        Text("和 TA 的相处", style = MaterialTheme.typography.titleSmall)
        TextButton(onClick = { timelinePage = true }, enabled = !actions.pending) { Text("TA 的动态 ›") }
        TextButton(onClick = { searchPage = true }, enabled = !actions.pending) { Text("查找聊天记录 ›") }
        TextButton(onClick = { supplementPage = true }, enabled = !actions.pending) { Text("我的补充设定 ›") }
        PlazaPublishRow(repository, owner, characterId, !actions.pending)
        companion.data?.let { InformationProactive(actions, companion, characterId, it) }
        VoiceToneRow(repository, owner, characterId, companion.data?.voiceId, !actions.pending) { voicePage = true }
        TextButton(onClick = { memoryPage = true }, enabled = !actions.pending) { Text("TA记住了什么") }
        InformationNames(actions, contact, characterId)
        (actions.error ?: companion.error)?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        if (actions.saved) Text(actions.notice ?: "已保存")
        InformationRemoval(actions, conversation.conversationId, characterId, navigation.back, onRemoved, navigation.back)
    }
}

/** 聊天信息页顶部的成员/资料入口（网页版成员 cell 同款）：点进资料页，朋友圈入口仍在资料页。 */
@Composable private fun ProfileEntryRow(
    repository: SessionRepository,
    owner: OwnerRecord,
    characterId: String,
    displayName: String,
    avatar: CharacterAvatar?,
    onOpen: () -> Unit,
) {
    Row(
        Modifier.fillMaxWidth().clickable(onClick = onOpen).padding(vertical = WbSpace.S3),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(WbSpace.S3),
    ) {
        RoleAvatar(repository, owner, RoleAvatarIdentity(characterId, displayName, avatar), 48.dp)
        Text(displayName, Modifier.weight(1f), style = MaterialTheme.typography.bodyLarge)
        Text("›", color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

@Composable private fun InformationMemoryMode(
    actions: InformationActions,
    companion: NativeRemote<CompanionEndpointsGetForCharacterResponse>,
    characterId: String,
    mode: String,
) {
    var show by remember(characterId) { mutableStateOf(false) }
    val choices = listOf("model_window" to "长期记忆（按模型容量）", "recent_summary" to "近期聊天和摘要")
    val label = choices.firstOrNull { it.first == mode }?.second ?: choices.first().second
    TextButton(enabled = !actions.pending, onClick = { show = true }) { Text("聊天记忆：$label ›") }
    if (show) {
        AlertDialog(
            onDismissRequest = { show = false },
            title = { Text("聊天记忆") },
            text = {
                Column {
                    Text("只对这位角色生效。按模型容量会尽量保留原文，并使用当前账号可用的长期记忆。近期模式定期整理摘要，整理后保留最近 8 条原文，摘要按现有规则计费。")
                    choices.forEach { (value, name) ->
                        TextButton(onClick = {
                            show = false
                            if (mode != value) {
                                actions.change(after = companion::refresh) {
                                    actions.call(
                                        Endpoints.companionEndpointsUpdateForCharacter,
                                        characterId,
                                        buildJsonObject { put("memoryMode", value) },
                                    )
                                }
                            }
                        }) { Text(if (mode == value) "✓ $name" else name) }
                    }
                }
            },
            confirmButton = { TextButton(onClick = { show = false }) { Text("关闭") } },
        )
    }
}

@Composable private fun InformationPreferences(
    actions: InformationActions,
    conversation: Conversation,
    companion: NativeRemote<CompanionEndpointsGetForCharacterResponse>,
    characterId: String,
) {
    InformationToggle("置顶聊天", conversation.state.pinned, !actions.pending) { value ->
        actions.change { actions.updateState(conversation.conversationId, buildJsonObject { put("pinned", value) }) }
    }
    InformationToggle("消息免打扰", conversation.state.muted, !actions.pending) { value ->
        actions.change { actions.updateState(conversation.conversationId, buildJsonObject { put("muted", value) }) }
    }
    companion.data?.let { settings ->
        InformationPersona(actions, companion, characterId, settings)
        InformationToggle("拆条", settings.splitBubbles, !actions.pending) { value ->
            actions.change(after = companion::refresh) {
                actions.call(Endpoints.companionEndpointsUpdateForCharacter, characterId, buildJsonObject { put("splitBubbles", value) })
            }
        }
        ChatStickerFrequencyRow(settings.aiStickerFrequency, settings.aiStickersEnabled, actions.pending || companion.loading) { value ->
            actions.change(synchronize = false) {
                companion.data =
                    actions.call(
                        Endpoints.companionEndpointsUpdateForCharacter,
                        characterId,
                        buildJsonObject { put("aiStickerFrequency", value?.let(::JsonPrimitive) ?: JsonNull) },
                    )
            }
        }
    }
}

@Composable private fun InformationNames(
    actions: InformationActions,
    contact: Contact?,
    characterId: String,
) {
    var remark by remember(contact?.remark) { mutableStateOf(contact?.remark.orEmpty()) }
    var addressAs by remember(contact?.addressAs) { mutableStateOf(contact?.addressAs.orEmpty()) }
    var relationship by remember(contact?.relationship) { mutableStateOf(contact?.relationship ?: "朋友") }
    OutlinedTextField(remark, { if (it.length <= 20) remark = it }, label = { Text("备注名") }, enabled = !actions.pending)
    OutlinedTextField(addressAs, { if (it.length <= 20) addressAs = it }, label = { Text("TA怎么叫我") }, enabled = !actions.pending)
    OutlinedTextField(relationship, { if (it.length <= 30) relationship = it }, label = { Text("我们的关系") }, enabled = !actions.pending)
    Button(enabled = !actions.pending && relationship.isNotBlank(), onClick = {
        actions.change {
            actions.call(
                Endpoints.contactsEndpointsUpdate,
                characterId,
                buildJsonObject {
                    put("remark", remark.takeIf { it.isNotBlank() }?.let(::JsonPrimitive) ?: JsonNull)
                    put("relationship", relationship)
                    put("addressAs", addressAs.takeIf { it.isNotBlank() }?.let(::JsonPrimitive) ?: JsonNull)
                },
            )
        }
    }) { Text("保存称呼和关系") }
}

@Composable private fun InformationRemoval(
    actions: InformationActions,
    conversationId: String,
    characterId: String,
    onBack: () -> Unit,
    onRemoved: () -> Unit,
    onReset: () -> Unit,
) {
    var confirmation by remember { mutableStateOf<String?>(null) }
    BackHandler {
        if (!actions.pending) {
            if (confirmation != null) {
                confirmation = null
            } else {
                onBack()
            }
        }
    }
    TextButton(enabled = !actions.pending, onClick = { confirmation = "clear" }) { Text("清空聊天记录") }
    TextButton(enabled = !actions.pending, onClick = { confirmation = "soft" }) { Text("删除好友") }
    TextButton(enabled = !actions.pending, onClick = { confirmation = "reset" }) { Text("重置角色") }
    confirmation?.let { mode ->
        InformationConfirmation(mode, actions.pending, { confirmation = null }) {
            if (mode == "reset") {
                confirmation = "resetConfirmed"
            } else {
                actions.change(after = {
                    confirmation = null
                    if (mode == "resetConfirmed") {
                        onReset()
                    } else if (mode != "clear") {
                        onRemoved()
                    }
                }) {
                    if (mode == "clear") {
                        actions.clear(conversationId)
                    } else {
                        actions.remove(characterId, if (mode == "soft") "soft" else "reset")
                    }
                }
            }
        }
    }
}

@Composable private fun InformationToggle(
    label: String,
    checked: Boolean,
    enabled: Boolean,
    onChange: (Boolean) -> Unit,
) {
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
        Text(label)
        Switch(checked, onChange, modifier = Modifier.semantics { contentDescription = label }, enabled = enabled)
    }
}

@Composable private fun InformationConfirmation(
    mode: String,
    pending: Boolean,
    onDismiss: () -> Unit,
    onConfirm: () -> Unit,
) {
    val text =
        when (mode) {
            "clear" -> "只清空聊天记录显示，TA的记忆和养成数据会保留"
            "soft" -> "角色和聊天将从列表移除，30天内重新添加可恢复，30天后自动彻底删除"
            "reset" ->
                "好友关系保留，不用重新申请。会清除你和 TA 的全部互动内容：聊天记录、记忆、熟悉度、卡片、宠物和养成数据，还有私人朋友圈的动态、评论、回复和点赞。" +
                    "微博同步过来的公开动态会保留，但下面的评论和点赞会一起删除。生态开关需要重新打开，没送到的慢信会作废，宠物相册里你上传的图片会删除。还会退出你们共同的群聊，之后需要重新拉群。重置后这些内容无法恢复。"
            "resetConfirmed" -> "重置后全部互动内容无法恢复，好友关系保留，可以直接继续聊天。"
            "purge" -> "这会永久删除聊天记录、记忆和养成数据，无法恢复"
            else -> "再次确认永久删除：重新添加也无法恢复这些数据"
        }
    AlertDialog(
        onDismissRequest = { if (!pending) onDismiss() },
        title = { Text("确认操作") },
        text = { Text(text) },
        confirmButton = { TextButton(onConfirm, enabled = !pending) { Text("确认") } },
        dismissButton = { TextButton(onDismiss, enabled = !pending) { Text("取消") } },
    )
}

@Composable private fun InformationPersona(
    actions: InformationActions,
    companion: NativeRemote<CompanionEndpointsGetForCharacterResponse>,
    characterId: String,
    settings: CompanionEndpointsGetForCharacterResponse,
) {
    var fit by remember(settings.personaFit) { mutableFloatStateOf((settings.personaFit ?: 3).toFloat()) }
    Text("人设贴合度：${fit.toInt()}（1更顺从，5更贴合人设）")
    Slider(fit, { fit = it }, valueRange = 1f..5f, steps = 3, enabled = !actions.pending, onValueChangeFinished = {
        actions.change(after = companion::refresh) {
            actions.call(Endpoints.companionEndpointsUpdateForCharacter, characterId, buildJsonObject { put("personaFit", fit.toInt()) })
        }
    })
}

private val proactiveFrequencies = listOf("low" to "少", "medium" to "适中", "high" to "多")

/** 主动消息（SIM-10、CHAT-13 第 2 条）：开关 + 三档频率，乐观更新，失败退回；另含角色生态参与开关。 */
@Composable private fun InformationProactive(
    actions: InformationActions,
    companion: NativeRemote<CompanionEndpointsGetForCharacterResponse>,
    characterId: String,
    settings: CompanionEndpointsGetForCharacterResponse,
) {
    val global =
        remote("${actions.owner.sessionId}:notification-settings") {
            actions.repository.call(
                Endpoints.identityEndpointsGetNotificationSettings,
                options = SessionCallOptions(owner = actions.owner, networkOnly = true),
            )
        }
    val globalOff = global.data?.proactiveMessagesEnabled == false
    var enabled by remember(settings.proactiveMessages) { mutableStateOf(settings.proactiveMessages ?: true) }
    var frequency by remember(settings.proactiveFrequency) { mutableStateOf(settings.proactiveFrequency ?: "medium") }
    InformationToggle("TA 主动找我", enabled && !globalOff, !actions.pending && !globalOff) { value ->
        val before = enabled
        enabled = value
        actions.change(after = companion::refresh, failed = { enabled = before }) {
            actions.call(Endpoints.companionEndpointsUpdateForCharacter, characterId, buildJsonObject { put("proactiveMessages", value) })
        }
    }
    if (globalOff) {
        Text("已在 我 › 服务 › 主动消息与免打扰 中关闭", style = MaterialTheme.typography.bodySmall)
    } else if (enabled) {
        Row(horizontalArrangement = Arrangement.spacedBy(WbSpace.S3)) {
            Text("频率")
            proactiveFrequencies.forEach { (id, label) ->
                FilterChip(
                    selected = frequency == id,
                    enabled = !actions.pending,
                    onClick = {
                        if (frequency != id) {
                            val before = frequency
                            frequency = id
                            actions.change(after = {
                                actions.notice = "下一次主动消息开始生效"
                                companion.refresh()
                            }, failed = { frequency = before }) {
                                actions.call(
                                    Endpoints.companionEndpointsUpdateForCharacter,
                                    characterId,
                                    buildJsonObject { put("proactiveFrequency", id) },
                                )
                            }
                        }
                    },
                    label = { Text(label) },
                )
            }
        }
    }
    InformationCalls(actions, companion, characterId, settings, global.data?.proactiveCallsEnabled == false)
    val ecology = characterEcology(actions.repository, actions.owner, characterId)
    val current = ecology.data
    if (current != null && ecology.error == null) {
        val character = current.characters.find { it.characterId == characterId }
        if (current.eligible && current.enabled && character != null) {
            InformationToggle("TA 参与角色生态", character.enabled, !actions.pending && !ecology.loading) { value ->
                actions.change(after = ecology::refresh) {
                    actions.call(Endpoints.ecologyEndpointsSetCharacter, characterId, buildJsonObject { put("enabled", value) })
                }
            }
        } else {
            current.dailyNotice(characterId)?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
        }
    }
}

/**
 * 「TA 给我打电话」（MED-07 第 1 条）：默认关闭；全局开关关闭时置灰。打开时检查通知与全屏通知权限（media-l5.md 7.4），
 * 没有全屏通知权限时开关照常打开，下方说明「锁屏时只会收到通知」+「去设置」。
 */
@Composable private fun InformationCalls(
    actions: InformationActions,
    companion: NativeRemote<CompanionEndpointsGetForCharacterResponse>,
    characterId: String,
    settings: CompanionEndpointsGetForCharacterResponse,
    globalOff: Boolean,
) {
    val context = LocalContext.current
    val permissions = rememberCallPermissionFlow()
    var enabled by remember(settings.proactiveCalls) { mutableStateOf(settings.proactiveCalls ?: false) }
    InformationToggle("TA 给我打电话", enabled && !globalOff, !actions.pending && !globalOff) { value ->
        val before = enabled
        enabled = value
        if (value) permissions()
        actions.change(after = companion::refresh, failed = { enabled = before }) {
            actions.call(Endpoints.companionEndpointsUpdateForCharacter, characterId, buildJsonObject { put("proactiveCalls", value) })
        }
    }
    if (globalOff) {
        Text("已在 我 › 服务 › 主动消息与免打扰 中关闭", style = MaterialTheme.typography.bodySmall)
    } else if (enabled && !canUseFullScreen(context)) {
        Row(verticalAlignment = androidx.compose.ui.Alignment.CenterVertically) {
            Text("未允许全屏通知，锁屏时只会收到通知", Modifier.weight(1f), style = MaterialTheme.typography.bodySmall)
            TextButton(onClick = { openFullScreenSettings(context) }) { Text("去设置") }
        }
    }
}
