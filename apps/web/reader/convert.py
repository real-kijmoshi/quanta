"""Make encoder.onnx and decoder.onnx from the BTTR checkpoint. See README.md for where both come from.

    git clone https://github.com/Green-Wood/BTTR
    pip install torch torchvision onnx onnxruntime onnxscript einops pillow
    python convert.py BTTR pretrained-2014.ckpt
"""
import sys
import types

import torch
from onnxruntime.quantization import QuantType, quantize_dynamic

source, checkpoint = sys.argv[1:3]


# The training tools the source imports are not needed to run the model.
class Module(torch.nn.Module):
    @property
    def device(self):
        return next(iter([*self.parameters(), *self.buffers()]), torch.zeros(0)).device


for name, members in {
    "pytorch_lightning": {"LightningModule": Module, "LightningDataModule": object},
    "torchmetrics": {"Metric": object},
    "editdistance": {},
}.items():
    sys.modules[name] = types.ModuleType(name)
    vars(sys.modules[name]).update(members)
sys.path.insert(0, source)
from bttr.model.bttr import BTTR  # noqa: E402


class Inert(dict):
    """Stands in for the training objects in the checkpoint, so that none of its code runs."""


INERT = [(Inert, f"pytorch_lightning.{name}") for name in (
    "callbacks.model_checkpoint.ModelCheckpoint", "callbacks.lr_monitor.LearningRateMonitor", "utilities.parsing.AttributeDict")]
with torch.serialization.safe_globals(INERT):
    weights = torch.load(checkpoint, map_location="cpu", weights_only=True)["state_dict"]
model = BTTR(d_model=256, growth_rate=24, num_layers=16, nhead=8, num_decoder_layers=3, dim_feedforward=1024, dropout=0.3)
model.load_state_dict({key.removeprefix("bttr."): value for key, value in weights.items()})
model.eval()


class Encoder(torch.nn.Module):
    """One picture, white ink on black [1, 1, h, w] -> what is in it [1, t, 256]."""

    def __init__(self):
        super().__init__()
        self.encoder = model.encoder

    def forward(self, image):
        return self.encoder(image, torch.zeros_like(image[:, 0], dtype=torch.bool))[0]


def attend(layer, query, memory, mask=None):
    """nn.MultiheadAttention written out: the exporter would fix the batch size and the length."""
    heads, size = layer.num_heads, layer.embed_dim
    width = size // heads
    split = lambda x: x.reshape(x.shape[0], -1, heads, width).transpose(1, 2)
    q, k, v = (split(torch.nn.functional.linear(x, layer.in_proj_weight[i * size:(i + 1) * size], layer.in_proj_bias[i * size:(i + 1) * size]))
               for i, x in enumerate((query, memory, memory)))
    scores = q @ k.transpose(-1, -2) / width**0.5
    if mask is not None:
        scores = scores + mask
    return layer.out_proj((scores.softmax(-1) @ v).transpose(1, 2).reshape(query.shape[0], -1, size))


class Decoder(torch.nn.Module):
    """Rows of symbols [b, l] about one picture -> log probabilities of the next symbol [b, l, symbols]."""

    def __init__(self):
        super().__init__()
        self.decoder = model.decoder
        self.register_buffer("later", torch.triu(torch.full((256, 256), -1e9), 1))

    def forward(self, feature, tokens):
        length = tokens.shape[1]
        x = self.decoder.word_embed(tokens) + self.decoder.pos_enc.pe[:length][None]
        for layer in self.decoder.model.layers:
            x = layer.norm1(x + attend(layer.self_attn, x, x, self.later[:length, :length]))
            x = layer.norm2(x + attend(layer.multihead_attn, x, feature))
            x = layer.norm3(x + layer.linear2(torch.relu(layer.linear1(x))))
        return torch.log_softmax(self.decoder.proj(x), -1)


with torch.no_grad():
    image = torch.rand(1, 1, 93, 271)
    feature = Encoder()(image)
    tokens = torch.randint(3, 113, (3, 7))
    ours = Decoder()(feature, tokens)
    theirs = model.decoder(feature.expand(3, -1, -1), torch.zeros(3, feature.shape[1], dtype=torch.bool), tokens).log_softmax(-1)
    assert torch.allclose(ours, theirs, atol=1e-3), "the written-out decoder differs from the original"
    torch.onnx.export(Encoder().eval(), (image,), "encoder.full.onnx", input_names=["image"], output_names=["feature"],
                      dynamic_axes={"image": {2: "h", 3: "w"}, "feature": {1: "t"}}, opset_version=17, dynamo=False)
    torch.onnx.export(Decoder().eval(), (feature, tokens), "decoder.full.onnx", input_names=["feature", "tokens"], output_names=["scores"],
                      dynamic_axes={"feature": {1: "t"}, "tokens": {0: "b", 1: "l"}, "scores": {0: "b", 1: "l"}}, opset_version=17, dynamo=False)
quantize_dynamic("encoder.full.onnx", "encoder.onnx", weight_type=QuantType.QUInt8)
quantize_dynamic("decoder.full.onnx", "decoder.onnx", weight_type=QuantType.QInt8, per_channel=True)
