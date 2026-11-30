package app.weiban.feature.chat

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import app.weiban.contracts.UserUpdateSettingsUpdated
import app.weiban.data.AppUpdates
import app.weiban.designsystem.MenuRow
import app.weiban.designsystem.tokens.WbSpace
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.filterIsInstance
import java.time.Instant

private const val STICKER_FREQUENCY_TITLE = "角色表情包频率"
private val stickerOptions = listOf(null to "跟随全局设置", "off" to "不发", "low" to "少发", "normal" to "适中", "high" to "多发")

@Composable internal fun ChatStickerFrequencyRow(
    frequency: String?,
    globallyEnabled: Boolean?,
    pending: Boolean,
    onSave: (String?) -> Unit,
) {
    var show by remember { mutableStateOf(false) }
    if (globallyEnabled == false) {
        MenuRow(STICKER_FREQUENCY_TITLE, value = "全局已关闭")
        Text("可在「我 › 设置 › 角色表情包」打开。", style = MaterialTheme.typography.bodySmall)
    } else {
        val label = stickerOptions.firstOrNull { it.first == frequency }?.second
        MenuRow(STICKER_FREQUENCY_TITLE, value = label, enabled = !pending) { show = true }
    }
    if (show && globallyEnabled != false) {
        AlertDialog(
            onDismissRequest = { show = false },
            title = { Text(STICKER_FREQUENCY_TITLE) },
            text = {
                Column(Modifier.verticalScroll(rememberScrollState()).selectableGroup()) {
                    Text("仅对当前聊天生效", style = MaterialTheme.typography.bodySmall)
                    for ((id, label) in stickerOptions) {
                        val selected = id == frequency
                        Row(
                            Modifier.fillMaxWidth().heightIn(min = 48.dp).selectable(selected, role = Role.RadioButton) {
                                show = false
                                if (!selected) onSave(id)
                            },
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(WbSpace.S3),
                        ) {
                            RadioButton(selected, onClick = null)
                            Text(label)
                        }
                    }
                }
            },
            confirmButton = { TextButton(onClick = { show = false }) { Text("关闭") } },
        )
    }
}

@Composable internal fun ChatStickerPreferenceNotice(
    conversationId: String,
    visible: Boolean,
    onInformation: () -> Unit,
) {
    var notice by remember(conversationId, visible) { mutableStateOf<String?>(null) }
    LaunchedEffect(conversationId, visible) {
        if (!visible) return@LaunchedEffect
        AppUpdates.updates
            .filterIsInstance<UserUpdateSettingsUpdated>()
            .filter { update ->
                update.data.stickerPreferenceChange?.conversationId == conversationId &&
                    System.currentTimeMillis() - Instant.parse(update.occurredAt).toEpochMilli() <= 30_000L
            }.collectLatest { update ->
                notice =
                    when (update.data.stickerPreferenceChange?.frequency) {
                        "off" -> "已记住：这段聊天里角色以后不发表情包"
                        "low" -> "已记住：这段聊天里角色以后少发表情包"
                        "normal" -> "已记住：这段聊天里角色发表情包的频率设为适中"
                        "high" -> "已记住：这段聊天里角色以后会多发表情包"
                        else -> "已记住：这段聊天的角色表情包频率跟随全局设置"
                    }
                delay(6_000L)
                notice = null
            }
    }
    notice?.let { message ->
        Row(
            Modifier.fillMaxWidth().padding(horizontal = WbSpace.S5).semantics { liveRegion = LiveRegionMode.Polite },
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(message, Modifier.weight(1f), style = MaterialTheme.typography.bodySmall)
            TextButton(onClick = onInformation) { Text("去修改") }
        }
    }
}
