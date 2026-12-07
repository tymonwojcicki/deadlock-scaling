"""Train the hero-blind win probability model and predict every snapshot out of fold.

Matches are split into two folds; each fold is predicted by a model trained on the other,
so no match's win probability comes from a model that saw its result.
"""

from pathlib import Path

import lightgbm
import numpy
import polars
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import log_loss
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler

DATA_DIRECTORY = Path(__file__).parent / "data"
SNAPSHOT_FILES = str(DATA_DIRECTORY / "match_snapshots" / "*.parquet")
WIN_PROBABILITY_PATH = DATA_DIRECTORY / "win_probabilities.parquet"
FOLD_COUNT = 2
EARLY_STOPPING_FRACTION = 0.1
# duration_s would reveal the match length; hero ids would break hero-blindness.
NON_FEATURE_COLUMNS = {
    "match_id",
    "duration_s",
    "team0_won",
    "team0_hero_ids",
    "team1_hero_ids",
}
LIGHTGBM_PARAMETERS = {
    "objective": "binary",
    "learning_rate": 0.1,
    "num_leaves": 63,
    "min_data_in_leaf": 200,
    "feature_fraction": 0.8,
    "num_threads": 16,
    "verbose": -1,
}


def team_swapped_feature_names(feature_names: list[str]) -> list[str]:
    """The feature order that describes the same snapshot from Team1's side."""

    def swap_team(name: str) -> str:
        if name.startswith("team0_"):
            return "team1_" + name.removeprefix("team0_")
        if name.startswith("team1_"):
            return "team0_" + name.removeprefix("team1_")
        return name

    return [swap_team(name) for name in feature_names]


def predict_symmetric(
    predict_team0_probability,
    features: numpy.ndarray,
    swapped_column_order: numpy.ndarray,
) -> numpy.ndarray:
    """Average the direct prediction with the team-swapped one, so P(Team0) = 1 - P(Team1) holds exactly."""
    return (
        predict_team0_probability(features)
        + 1
        - predict_team0_probability(features[:, swapped_column_order])
    ) / 2


def train_lightgbm(
    features: numpy.ndarray, labels: numpy.ndarray, match_ids: numpy.ndarray
):
    is_early_stopping_match = (
        match_ids * 2654435761 % 1000
    ) < EARLY_STOPPING_FRACTION * 1000
    training_set = lightgbm.Dataset(
        features[~is_early_stopping_match], labels[~is_early_stopping_match]
    )
    early_stopping_set = lightgbm.Dataset(
        features[is_early_stopping_match],
        labels[is_early_stopping_match],
        reference=training_set,
    )
    booster = lightgbm.train(
        LIGHTGBM_PARAMETERS,
        training_set,
        num_boost_round=2000,
        valid_sets=[early_stopping_set],
        callbacks=[lightgbm.early_stopping(50, verbose=False)],
    )
    print(f"  lightgbm stopped at {booster.best_iteration} rounds", flush=True)
    return lambda rows: booster.predict(rows, num_iteration=booster.best_iteration)


def train_logistic_baseline(features: numpy.ndarray, labels: numpy.ndarray):
    model = make_pipeline(StandardScaler(), LogisticRegression(max_iter=500))
    model.fit(features, labels)
    return lambda rows: model.predict_proba(rows)[:, 1]


def print_calibration(
    predicted_probabilities: numpy.ndarray, labels: numpy.ndarray
) -> None:
    bin_edges = numpy.linspace(0, 1, 11)
    bin_indices = numpy.clip(
        numpy.digitize(predicted_probabilities, bin_edges) - 1, 0, 9
    )
    print("  predicted   actual   snapshots")
    for bin_index in range(10):
        in_bin = bin_indices == bin_index
        if in_bin.any():
            print(
                f"  {predicted_probabilities[in_bin].mean():9.3f} {labels[in_bin].mean():8.3f} {in_bin.sum():11d}"
            )


def main() -> None:
    snapshots = polars.read_parquet(SNAPSHOT_FILES)
    feature_names = [
        name for name in snapshots.columns if name not in NON_FEATURE_COLUMNS
    ]
    swapped_column_order = numpy.array(
        [
            feature_names.index(name)
            for name in team_swapped_feature_names(feature_names)
        ]
    )
    features = snapshots.select(
        polars.col(feature_names).cast(polars.Float32)
    ).to_numpy()
    labels = snapshots["team0_won"].cast(polars.Int8).to_numpy()
    match_ids = snapshots["match_id"].to_numpy().astype(numpy.uint64)
    fold_of_row = (match_ids * 40503 % 7919) % FOLD_COUNT
    print(
        f"{len(snapshots)} snapshots, {len(numpy.unique(match_ids))} matches, {len(feature_names)} features",
        flush=True,
    )

    out_of_fold_probabilities = {
        "lightgbm": numpy.full(len(labels), numpy.nan),
        "logistic": numpy.full(len(labels), numpy.nan),
    }
    for fold in range(FOLD_COUNT):
        is_training_row = fold_of_row != fold
        print(f"fold {fold}: training on {is_training_row.sum()} snapshots", flush=True)
        trained_models = {
            "lightgbm": train_lightgbm(
                features[is_training_row],
                labels[is_training_row],
                match_ids[is_training_row],
            ),
            "logistic": train_logistic_baseline(
                features[is_training_row], labels[is_training_row]
            ),
        }
        for model_name, predict_team0_probability in trained_models.items():
            out_of_fold_probabilities[model_name][~is_training_row] = predict_symmetric(
                predict_team0_probability,
                features[~is_training_row],
                swapped_column_order,
            )

    for model_name, probabilities in out_of_fold_probabilities.items():
        assert not numpy.isnan(
            probabilities
        ).any(), f"{model_name}: some snapshots were never predicted"
        assert ((probabilities >= 0) & (probabilities <= 1)).all()
        print(
            f"\n{model_name}: out-of-fold log-loss {log_loss(labels, probabilities):.4f}"
        )
        print_calibration(probabilities, labels)

    polars.DataFrame(
        {
            "match_id": snapshots["match_id"],
            "snapshot_time_s": snapshots["snapshot_time_s"],
            "team0_win_probability": out_of_fold_probabilities["lightgbm"].astype(
                numpy.float32
            ),
        }
    ).write_parquet(WIN_PROBABILITY_PATH)
    print(f"\nwrote {WIN_PROBABILITY_PATH}")


if __name__ == "__main__":
    main()
